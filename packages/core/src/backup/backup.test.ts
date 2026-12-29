/**
 * Machine-backup unit tests.
 *
 * The argv assertions are exact-array on purpose, the same discipline `sync/args.test.ts` follows:
 * a wrong restic flag here does not fail loudly, it produces a snapshot that is quietly missing the
 * files a restore needs. Every fact asserted about restic's own behaviour was verified live against
 * restic 0.19.1 on 2026-08-16 — the observations are recorded in `ResticRunner.ts`'s module docs.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { SettingsStore } from '../settings/SettingsStore.js';
import { loadDeviceDocument } from '../settings/migrations.js';
import { DEVICE_SETTINGS_SCHEMA_VERSION } from '../settings/types.js';
import { MachineBackupManager, MachineBackupNotFoundError } from './MachineBackupManager.js';
import {
  DEFAULT_DAILY_BUDGET_BYTES,
  DEFAULT_RESERVE_BYTES,
  DEFAULT_RETENTION,
  MACHINE_BACKUP_REPO_ROOT,
  MIN_DAILY_BUDGET_BYTES,
  MIN_RESERVE_BYTES,
  MAX_BURST_WINDOW_MINUTES,
  MachineBackupError,
  NO_VSS_TAG,
  defaultRepoPathFor,
  defaultResticCacheDir,
  machineTagFor,
  detectSystemDrive,
  isSystemDrive,
  mergeMachineExcludes,
  normaliseRepoPath,
  slugifyMachineName,
  sourcePathsOverlap,
  type MachineBackup,
  type MachineBackupProgress,
} from './types.js';
import {
  RESTIC_UPLOAD_CONNECTIONS,
  ResticRunner,
  type ResticBackupOutcome,
  type ResticSpawn,
  buildBackupArgs,
  buildCatConfigArgs,
  buildForgetArgs,
  buildImageArgs,
  buildInitArgs,
  buildResticEnv,
  buildSnapshotsArgs,
  buildUnlockArgs,
  classifyResticExit,
  parseRestorePoints,
  parseResticMessage,
  resticRepositorySpec,
} from './ResticRunner.js';

const WINDOWS = process.platform === 'win32';
/** A source that is a drive root on Windows and the filesystem root elsewhere. */
const ROOT = WINDOWS ? 'C:/' : '/';
const ABS = (p: string): string => (WINDOWS ? `C:/${p}` : `/${p}`);

const BRIDGE = {
  url: 'http://127.0.0.1:1900/',
  user: 'admin',
  // `obscure()`'s output shape; the builders assert it looks obscured rather than raw.
  obscuredPass: 'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkw',
};

// ── excludes ─────────────────────────────────────────────────────────────────

void test('a Windows root source always gets the mandatory excludes, even with none configured', () => {
  const excludes = mergeMachineExcludes({ sourcePaths: ['C:/'], os: 'windows', systemDrive: 'C:' });
  assert.deepEqual(excludes, [
    'C:/pagefile.sys',
    'C:/hiberfil.sys',
    'C:/swapfile.sys',
    'C:/$Recycle.Bin',
    'C:/System Volume Information',
    'C:/Documents and Settings',
    'C:/Users/All Users',
    'C:/Users/Default User',
    'C:/Users/*/Application Data',
    'C:/Users/*/Cookies',
    'C:/Users/*/Local Settings',
    'C:/Users/*/My Documents',
    'C:/Users/*/NetHood',
    'C:/Users/*/PrintHood',
    'C:/Users/*/Recent',
    'C:/Users/*/SendTo',
    'C:/Users/*/Start Menu',
    'C:/Users/*/Templates',
    'C:/Users/*/AppData/Local/Microsoft/WindowsApps',
    'C:/Windows/System32/config/systemprofile/AppData/Local/Microsoft/WindowsApps',
  ]);
});

void test('the SYSTEM profile\'s WindowsApps stubs are excluded too — they sit outside Users\\', () => {
  // Verified live 2026-10-01 on Workstation: with the per-user exclude in place and the run elevated, 6
  // paths were still unreadable, all 0-byte `Archive, ReparsePoint` .exe stubs under
  // `C:\Windows\System32\config\systemprofile\AppData\Local\Microsoft\WindowsApps`. That profile
  // is not under `Users\`, so `Users/*/…` never matched it.
  const excludes = mergeMachineExcludes({ sourcePaths: ['C:/'], os: 'windows', systemDrive: 'C:' });
  assert.ok(
    excludes.includes('C:/Windows/System32/config/systemprofile/AppData/Local/Microsoft/WindowsApps'),
    excludes.join(', '),
  );
  // Like the junction names, it is only the SYSTEM profile on the system drive.
  const data = mergeMachineExcludes({ sourcePaths: ['C:/', 'D:/'], os: 'windows', systemDrive: 'C:' });
  assert.ok(!data.some((p) => p.startsWith('D:/Windows/')), data.join(', '));
  // Nothing wider than the one directory: the rest of `systemprofile` holds real data (certs, DPAPI).
  assert.ok(!excludes.includes('C:/Windows/System32/config/systemprofile'), excludes.join(', '));
});

void test('the per-profile WindowsApps alias dir is excluded — 0-byte stubs nobody can ever read', () => {
  // Verified live 2026-09-21 on Workstation: an ELEVATED, VSS-enabled run still reported 170 unreadable
  // paths, every one of them under `AppData\Local\Microsoft\WindowsApps` — app-execution aliases,
  // which are 0-byte `IO_REPARSE_TAG_APPEXECLINK` reparse points ("The file cannot be accessed by
  // the system" for every caller at every privilege level). Nothing is traded away by skipping
  // them; leaving them in made a complete snapshot keep announcing that files were missing.
  const excludes = mergeMachineExcludes({ sourcePaths: ['C:/'], os: 'windows', systemDrive: 'C:' });
  assert.ok(excludes.includes('C:/Users/*/AppData/Local/Microsoft/WindowsApps'), excludes.join(', '));

  // The Store payloads under `C:\Program Files\WindowsApps` are a DIFFERENT path with real content,
  // readable once elevated — excluding those would drop genuine data.
  assert.ok(
    !excludes.some((pattern) => /Program Files\/WindowsApps/i.test(pattern)),
    excludes.join(', '),
  );
});

void test('profile-junction excludes are NEVER applied to a non-system drive — they are real folders there', () => {
  // The junction names are only junctions on the volume carrying the Windows profiles. On a data
  // drive `D:\Documents and Settings` / `D:\Users\me\My Documents` are ordinary directories that may
  // hold the only copy of something, and excluding them would drop real files with no error at all.
  const excludes = mergeMachineExcludes({
    sourcePaths: ['C:/', 'D:/'],
    os: 'windows',
    systemDrive: 'C:',
  });
  assert.ok(excludes.includes('C:/Documents and Settings'), excludes.join(' '));
  assert.ok(excludes.includes('C:/Users/*/My Documents'), excludes.join(' '));
  // D: gets the genuinely per-volume names, and NOT one junction name.
  assert.ok(excludes.includes('D:/$Recycle.Bin'), excludes.join(' '));
  assert.ok(!excludes.some((p) => p.startsWith('D:/Users/')), excludes.join(' '));
  assert.ok(!excludes.includes('D:/Documents and Settings'), excludes.join(' '));
});

void test('an UNKNOWN system drive excludes no junctions at all rather than guessing C:', () => {
  // A Windows install on another letter would otherwise lose real data silently. The cost of
  // guessing wrong is data; the cost of not guessing is a slower walk.
  const excludes = mergeMachineExcludes({ sourcePaths: ['C:/'], os: 'windows' });
  assert.ok(excludes.includes('C:/pagefile.sys'), excludes.join(' '));
  assert.ok(!excludes.includes('C:/Documents and Settings'), excludes.join(' '));
  assert.ok(!excludes.some((p) => p.includes('My Documents')), excludes.join(' '));
});

void test('isSystemDrive compares drive letters case-insensitively and refuses an unknown drive', () => {
  assert.equal(isSystemDrive('C:/', 'C:'), true);
  assert.equal(isSystemDrive('c:/', 'C:'), true);
  assert.equal(isSystemDrive('C:/', 'c:'), true);
  assert.equal(isSystemDrive('D:/', 'C:'), false);
  assert.equal(isSystemDrive('C:/', undefined), false);
  assert.equal(isSystemDrive('C:/', ''), false);
});

void test('detectSystemDrive reads SystemDrive, falls back to SystemRoot, and is absent off Windows', () => {
  assert.equal(detectSystemDrive({ SystemDrive: 'C:' }, 'win32'), 'C:');
  assert.equal(detectSystemDrive({ SystemDrive: 'd:' }, 'win32'), 'D:');
  assert.equal(detectSystemDrive({ SystemRoot: 'E:\\Windows' }, 'win32'), 'E:');
  assert.equal(detectSystemDrive({}, 'win32'), undefined);
  assert.equal(detectSystemDrive({ SystemDrive: 'C:' }, 'linux'), undefined);
});

void test('the mandatory excludes are anchored under the root, not matched by bare name', () => {
  // An unanchored `pagefile.sys` pattern would also drop a user's own file of that name anywhere in
  // the tree — which on a whole-machine backup is a silent data omission, not a tidy-up.
  const excludes = mergeMachineExcludes({ sourcePaths: ['D:/'], os: 'windows' });
  assert.ok(excludes.every((p) => p.startsWith('D:/')), excludes.join(' '));
});

void test('a Windows source that is NOT a drive root gets no root excludes', () => {
  const excludes = mergeMachineExcludes({ sourcePaths: ['C:/Users/sam'], os: 'windows' });
  assert.deepEqual(excludes, []);
});

void test('a Linux machine gets none of the Windows names, but does get its own root excludes', () => {
  const excludes = mergeMachineExcludes({ sourcePaths: ['/'], os: 'linux' });
  assert.deepEqual(excludes, [
    '/proc',
    '/sys',
    '/dev',
    '/run',
    '/var/tmp/scramble-webdav-upload-*',
    '/tmp/scramble-webdav-upload-*',
  ]);
  assert.ok(!excludes.some((p) => p.toLowerCase().includes('pagefile')), excludes.join(' '));
});

void test('a Linux root source always gets its mandatory pseudo-filesystem excludes, even with none configured', () => {
  const excludes = mergeMachineExcludes({ sourcePaths: ['/'], os: 'linux' });
  for (const p of ['/proc', '/sys', '/dev', '/run']) assert.ok(excludes.includes(p), excludes.join(' '));
});

void test("the bridge's scratch upload buffers are excluded on Linux — they vanish mid-walk and read as unreadable", () => {
  const excludes = mergeMachineExcludes({ sourcePaths: ['/'], os: 'linux' });
  // The exact patterns, not a prefix: an over-broad `/var/tmp` exclude would drop files a user keeps.
  assert.ok(excludes.includes('/var/tmp/scramble-webdav-upload-*'), excludes.join(' '));
  assert.ok(excludes.includes('/tmp/scramble-webdav-upload-*'), excludes.join(' '));
  assert.ok(!excludes.includes('/var/tmp'), excludes.join(' '));
  assert.ok(!excludes.includes('/tmp'), excludes.join(' '));
  // And only where the bridge's tmpdir can be: a non-root Linux source, or any other OS, gets none.
  assert.deepEqual(mergeMachineExcludes({ sourcePaths: ['/home/sam'], os: 'linux' }), []);
  assert.deepEqual(mergeMachineExcludes({ sourcePaths: ['/'], os: 'macos' }), []);
});

void test('a Linux source that is NOT the root gets no root excludes', () => {
  const excludes = mergeMachineExcludes({ sourcePaths: ['/home/sam'], os: 'linux' });
  assert.deepEqual(excludes, []);
});

void test('a macOS machine gets no Linux root excludes — /proc etc. are not verified there', () => {
  const excludes = mergeMachineExcludes({ sourcePaths: ['/'], os: 'macos' });
  assert.deepEqual(excludes, []);
});

void test("restic's own cache is excluded — backing up this repo's cache is circular", () => {
  const excludes = mergeMachineExcludes({
    sourcePaths: ['C:/'],
    os: 'windows',
    resticCacheDir: 'C:\\Users\\sam\\AppData\\Local\\restic',
  });
  assert.ok(excludes.includes('C:/Users/sam/AppData/Local/restic'), excludes.join(' '));
});

void test('caller excludes are appended after the mandatory ones and de-duplicated', () => {
  const excludes = mergeMachineExcludes({
    sourcePaths: ['C:/'],
    os: 'windows',
    excludes: ['C:/pagefile.sys', '**/node_modules/**', '**/node_modules/**'],
  });
  assert.equal(excludes.filter((p) => p === 'C:/pagefile.sys').length, 1);
  assert.equal(excludes.filter((p) => p === '**/node_modules/**').length, 1);
  assert.equal(excludes.at(-1), '**/node_modules/**');
});

void test('defaultResticCacheDir follows restic\'s own rules per platform', () => {
  assert.equal(
    defaultResticCacheDir({ LOCALAPPDATA: 'C:/Users/x/AppData/Local' }, 'win32'),
    'C:/Users/x/AppData/Local/restic',
  );
  assert.equal(defaultResticCacheDir({ HOME: '/home/x' }, 'linux'), '/home/x/.cache/restic');
  assert.equal(defaultResticCacheDir({ HOME: '/Users/x' }, 'darwin'), '/Users/x/Library/Caches/restic');
  assert.equal(defaultResticCacheDir({ RESTIC_CACHE_DIR: '/tmp/rc' }, 'linux'), '/tmp/rc');
  // Nothing to anchor to: emit no exclude rather than a guessed path that might match real data.
  assert.equal(defaultResticCacheDir({}, 'linux'), undefined);
});

// ── backup argv ──────────────────────────────────────────────────────────────

void test('a non-elevated Windows whole-partition run produces exactly this argv', () => {
  assert.deepEqual(
    buildBackupArgs({
      sourcePaths: ['C:/'],
      os: 'windows',
      tags: ['seed'],
      resticCacheDir: 'C:/Users/sam/AppData/Local/restic',
      // Explicit so the assertion is the same on a CI box whose own system drive is not C:.
      systemDrive: 'C:',
    }),
    [
      'backup',
      'C:/',
      '--json',
      '-o',
      'rclone.connections=3',
      '--exclude-cloud-files',
      '--skip-if-unchanged',
      '--tag',
      'seed',
      '--tag',
      NO_VSS_TAG,
      '--exclude',
      'C:/pagefile.sys',
      '--exclude',
      'C:/hiberfil.sys',
      '--exclude',
      'C:/swapfile.sys',
      '--exclude',
      'C:/$Recycle.Bin',
      '--exclude',
      'C:/System Volume Information',
      '--exclude',
      'C:/Documents and Settings',
      '--exclude',
      'C:/Users/All Users',
      '--exclude',
      'C:/Users/Default User',
      '--exclude',
      'C:/Users/*/Application Data',
      '--exclude',
      'C:/Users/*/Cookies',
      '--exclude',
      'C:/Users/*/Local Settings',
      '--exclude',
      'C:/Users/*/My Documents',
      '--exclude',
      'C:/Users/*/NetHood',
      '--exclude',
      'C:/Users/*/PrintHood',
      '--exclude',
      'C:/Users/*/Recent',
      '--exclude',
      'C:/Users/*/SendTo',
      '--exclude',
      'C:/Users/*/Start Menu',
      '--exclude',
      'C:/Users/*/Templates',
      '--exclude',
      'C:/Users/*/AppData/Local/Microsoft/WindowsApps',
      '--exclude',
      'C:/Windows/System32/config/systemprofile/AppData/Local/Microsoft/WindowsApps',
      '--exclude',
      'C:/Users/sam/AppData/Local/restic',
    ],
  );
});

void test('a WINDOWS run excludes online-only cloud files — and no other platform may be sent the flag', () => {
  // A dehydrated placeholder (OneDrive Files On-Demand, iCloud Photos, Drive streaming) reports its
  // full size while occupying no disk, and READING one downloads it. Measured on Workstation
  // 2026-08-27: restic sized the machine at 945 GiB against 726 GiB genuinely used, the ~225 GiB gap
  // being `Pictures\iCloud Photos`. Left in, a whole-machine backup hydrates those files and pushes
  // them through the 70 GB/day allowance — re-uploading data the machine never held.
  assert.ok(buildBackupArgs({ sourcePaths: ['C:/'], os: 'windows' }).includes('--exclude-cloud-files'));

  // The gate is the point of this test. This flag was briefly emitted unconditionally, on the
  // assumption that "macOS iCloud and Linux clients dehydrate too" — an assumption nobody checked.
  // Verified live 2026-09-07 against the restic that actually runs on the Linux box (0.18.1):
  // `restic backup --help` does not list `--exclude-cloud-files` at all. restic rejects an unknown
  // flag during argv parsing, so it exits BEFORE emitting any `--json` line, `classifyResticExit`
  // falls through to its default arm, and every Linux and NAS run would have reported the generic
  // "The backup failed." for ever. It never fired only because the Linux box's deployed `dist`
  // predated the change — so shipping the next build there was itself the trigger.
  for (const os of ['linux', 'macos', 'other'] as const) {
    const args = buildBackupArgs({ sourcePaths: [ABS('data')], os });
    assert.ok(
      !args.includes('--exclude-cloud-files'),
      `${os} must never be sent a Windows-only flag: ${args.join(' ')}`,
    );
  }
});

void test('an elevated run takes the VSS snapshot and is NOT tagged no-vss', () => {
  const args = buildBackupArgs({ sourcePaths: ['C:/'], os: 'windows', useFsSnapshot: true });
  assert.ok(args.includes('--use-fs-snapshot'));
  assert.equal(args.includes(NO_VSS_TAG), false);
});

void test('the no-vss tag is Windows-only — a Linux snapshot is not marked as missing VSS', () => {
  // VSS is a Windows facility. Tagging a Linux run with it says "the files the system held open are
  // absent", which is not true and which a client renders as a warning. Found live on homeserver: nine
  // perfectly good restore points, every one badged `no VSS`.
  const linux = buildBackupArgs({ os: 'linux', sourcePaths: ['/'] });
  assert.equal(linux.includes(NO_VSS_TAG), false);
  assert.equal(
    linux.some((a) => a === NO_VSS_TAG),
    false,
  );

  // The Windows case still gets it, unelevated.
  const windows = buildBackupArgs({ os: 'windows', sourcePaths: ['C:/'] });
  assert.ok(windows.includes(NO_VSS_TAG));
});

test('the no-vss tag is derived, and a caller may not set it by hand', () => {
  // Otherwise a snapshot missing every locked Windows file could be labelled as a complete one.
  assert.throws(
    () => buildBackupArgs({ sourcePaths: ['C:/'], os: 'windows', useFsSnapshot: true, tags: [NO_VSS_TAG] }),
    MachineBackupError,
  );
});

void test('--use-fs-snapshot is refused on a non-Windows machine', () => {
  // restic exits 1 on it rather than ignoring it (verified), so the run would never start.
  assert.throws(
    () => buildBackupArgs({ sourcePaths: ['/'], os: 'linux', useFsSnapshot: true }),
    MachineBackupError,
  );
});

void test('the snapshot host can be pinned — the NAS owns its snapshots, homeserver only runs them', () => {
  const args = buildBackupArgs({ sourcePaths: [ABS('mnt/nas/share')], os: 'linux', host: 'nas' });
  const at = args.indexOf('--host');
  assert.notEqual(at, -1);
  assert.equal(args[at + 1], 'nas');
});

void test('a tag with a comma is refused — restic would silently split it into two', () => {
  assert.throws(
    () => buildBackupArgs({ sourcePaths: [ROOT], os: 'linux', tags: ['seed,extra'] }),
    MachineBackupError,
  );
});

void test('overlapping source paths are refused rather than walked twice', () => {
  assert.throws(
    () => buildBackupArgs({ sourcePaths: [ABS('data'), ABS('data/photos')], os: 'linux' }),
    MachineBackupError,
  );
});

void test('a relative source path is refused', () => {
  assert.throws(() => buildBackupArgs({ sourcePaths: ['data'], os: 'linux' }), MachineBackupError);
});

void test('no sources at all is refused', () => {
  assert.throws(() => buildBackupArgs({ sourcePaths: [], os: 'linux' }), MachineBackupError);
});

// ── uploads at once ──────────────────────────────────────────────────────────

void test('restic sends fewer uploads at once than the bridge takes, for files and for disk images', () => {
  // The bridge reads 4 at a time. A 5th (restic's default) fills the HTTP/2 window all of them share and
  // everything stands still until the 5-minute timeout (a Linux server, 2026-12-27..29). Raise it only with proof.
  assert.equal(RESTIC_UPLOAD_CONNECTIONS, 3);
  const files = buildBackupArgs({ sourcePaths: ['/home/user'], os: 'linux' });
  const image = buildImageArgs({ device: '/dev/sda1', disk: 'sda', partition: 1 });
  for (const args of [files, image]) {
    assert.equal(args[args.indexOf('-o') + 1], 'rclone.connections=3');
    assert.equal(args.filter((a) => a === '-o').length, 1);
  }
  // After `--` it would be part of the command restic runs, not an option.
  assert.ok(image.indexOf('-o') < image.indexOf('--'));
});

// ── retention argv ───────────────────────────────────────────────────────────

void test("Laurenz's retention is exactly --keep-daily 3 --keep-weekly 2, and never prunes", () => {
  assert.deepEqual(buildForgetArgs({ retention: DEFAULT_RETENTION }), [
    'forget',
    '--json',
    '--keep-daily',
    '3',
    '--keep-weekly',
    '2',
  ]);
});

void test('--prune is opt-in: it rewrites packs and spends the same daily allowance', () => {
  const args = buildForgetArgs({ retention: DEFAULT_RETENTION, prune: true, host: 'nas' });
  assert.ok(args.includes('--prune'));
  assert.deepEqual(args.slice(-3), ['--host', 'nas', '--prune']);
});

void test('a retention policy that keeps nothing is refused', () => {
  // It would delete every restore point the machine has on the next retention run.
  assert.throws(
    () => buildForgetArgs({ retention: { keepDaily: 0, keepWeekly: 0 } }),
    MachineBackupError,
  );
  // Keeping only weeklies is legal, if unusual.
  assert.ok(buildForgetArgs({ retention: { keepDaily: 0, keepWeekly: 2 } }).length > 0);
});

void test('snapshots and unlock argv', () => {
  assert.deepEqual(buildSnapshotsArgs(), ['snapshots', '--json']);
  assert.deepEqual(buildSnapshotsArgs({ host: 'nas', latest: 5 }), [
    'snapshots',
    '--json',
    '--host',
    'nas',
    '--latest',
    '5',
  ]);
  assert.deepEqual(buildUnlockArgs(), ['unlock']);
  assert.deepEqual(buildUnlockArgs({ removeAll: true }), ['unlock', '--remove-all']);
});

void test('a snapshots listing without a machine tag is never emitted by a real caller, but the argv itself is exact when one is given', () => {
  // `listRestorePoints` in the daemon always passes `machineTagFor(machineId)` — this is the argv
  // that scoping produces. `--tag` before `--latest`, matching the flag order restic documents.
  assert.deepEqual(buildSnapshotsArgs({ tag: machineTagFor('m-123'), host: 'nas', latest: 5 }), [
    'snapshots',
    '--json',
    '--host',
    'nas',
    '--tag',
    'machine:m-123',
    '--latest',
    '5',
  ]);
});

void test('a comma in a tag filter is refused rather than silently becoming an AND-list', () => {
  // restic itself splits `--tag a,b` into two required tags; letting that through here would filter
  // by MORE than the machine's own tag, which is the opposite of loosening a scope by accident, but
  // still wrong — and a machine id can never legitimately contain a comma, so this only ever fires
  // on a caller bug.
  assert.throws(() => buildSnapshotsArgs({ tag: 'machine:a,machine:b' }), MachineBackupError);
});

void test('machineTagFor: the tag every run of one machine must carry', () => {
  assert.equal(machineTagFor('abc-123'), 'machine:abc-123');
  // Two different machines must never collide onto the same tag.
  assert.notEqual(machineTagFor('machine-a'), machineTagFor('machine-b'));
});

void test('the first-run pair: prove the repository is absent, then create it', () => {
  // `cat config` is the cheapest call restic has, and its exit code is what separates "ready" from
  // "initialise it" from "wrong passphrase" — the last of which must NEVER init, or a second empty
  // repository appears beside the real one and the seed silently starts over into it.
  assert.deepEqual(buildCatConfigArgs(), ['cat', 'config']);
  assert.deepEqual(buildInitArgs(), ['init', '--json']);
});

// ── the environment ──────────────────────────────────────────────────────────

void test('the repository is addressed through the bridge remote, with no config file anywhere', () => {
  assert.equal(
    resticRepositorySpec('scramble', 'machine-backups/workstation-windows'),
    'rclone:scramble:machine-backups/workstation-windows',
  );
});

void test('a repo path carrying rclone syntax is refused', () => {
  // `:` and `,` would redefine which backend the repository lives on.
  assert.throws(() => resticRepositorySpec('scramble', 'machine-backups/a:b'), MachineBackupError);
  assert.throws(() => resticRepositorySpec('scramble', 'machine-backups/a,b'), MachineBackupError);
  assert.throws(() => resticRepositorySpec('scramble', 'machine-backups/../vaults'), MachineBackupError);
});

void test('a repo path outside machine-backups/ is refused', () => {
  // restic writes content-addressed blobs; pointed at a vault it would scatter them through folders
  // the user browses in the Scramble web app.
  assert.throws(() => normaliseRepoPath('vaults/photos'), MachineBackupError);
  assert.throws(() => normaliseRepoPath(MACHINE_BACKUP_REPO_ROOT), MachineBackupError);
  assert.equal(normaliseRepoPath('/machine-backups/workstation//'), 'machine-backups/workstation');
});

void test('the environment carries the password FILE, never a password, and scrubs ambient state', () => {
  const env = buildResticEnv({
    repoPath: 'machine-backups/workstation-windows',
    passwordFile: ABS('cfg/restic-password.env'),
    bridge: BRIDGE,
    base: {
      PATH: '/usr/bin',
      // An ambient repository/password from the user's shell must not reach the child: one would
      // point the run at a different repo, the other defeats the password-file rule entirely.
      RESTIC_REPOSITORY: '/somewhere/else',
      RESTIC_PASSWORD: 'leaked',
      RCLONE_CONFIG: '/home/x/rclone.conf',
      KEEP_ME: 'yes',
    },
  });
  assert.equal(env['RESTIC_REPOSITORY'], 'rclone:scramble:machine-backups/workstation-windows');
  assert.equal(env['RESTIC_PASSWORD_FILE'], ABS('cfg/restic-password.env'));
  assert.equal('RESTIC_PASSWORD' in env, false);
  assert.equal('RCLONE_CONFIG' in env, false);
  assert.equal(env['KEEP_ME'], 'yes');
  assert.equal(env['RCLONE_CONFIG_SCRAMBLE_TYPE'], 'webdav');
  assert.equal(env['RCLONE_CONFIG_SCRAMBLE_URL'], 'http://127.0.0.1:1900/');
});

void test('progress frames are forced on: off a terminal restic emits none at all', () => {
  const env = buildResticEnv({
    repoPath: 'machine-backups/m',
    passwordFile: ABS('pw'),
    bridge: BRIDGE,
    base: {},
  });
  assert.equal(env['RESTIC_PROGRESS_FPS'], '1');
});

void test('a relative password file is refused rather than failing later as "wrong passphrase"', () => {
  assert.throws(
    () =>
      buildResticEnv({
        repoPath: 'machine-backups/m',
        passwordFile: 'restic-password.env',
        bridge: BRIDGE,
        base: {},
      }),
    MachineBackupError,
  );
});

void test("an explicit rclone binary joins PATH rather than restic's word-split -o option", () => {
  const env = buildResticEnv({
    repoPath: 'machine-backups/m',
    passwordFile: ABS('pw'),
    bridge: BRIDGE,
    rclonePath: ABS('tools/rclone/rclone.exe'),
    base: { PATH: '/usr/bin' },
  });
  assert.ok((env['PATH'] ?? '').startsWith(dirname(ABS('tools/rclone/rclone.exe'))), env['PATH']);
  assert.ok((env['PATH'] ?? '').includes('/usr/bin'), env['PATH']);
});

// ── the --json protocol ──────────────────────────────────────────────────────

void test('a status frame decodes into progress fields', () => {
  const message = parseResticMessage(
    '{"message_type":"status","percent_done":0.5,"total_files":3,"files_done":1,' +
      '"total_bytes":63000012,"bytes_done":31500006,"current_files":["C:/a.bin"],"seconds_remaining":12}',
  );
  assert.deepEqual(message, {
    type: 'status',
    percentDone: 0.5,
    totalFiles: 3,
    filesDone: 1,
    totalBytes: 63000012,
    bytesDone: 31500006,
    secondsRemaining: 12,
    currentFiles: ['C:/a.bin'],
  });
});

void test('restic omits empty fields, and the parser must not invent them', () => {
  // Verified live: a completed status frame carried only percent/files/bytes — no `current_files`,
  // no `error_count`. `exactOptionalPropertyTypes` means absent must stay absent.
  const message = parseResticMessage('{"message_type":"status","percent_done":1,"files_done":3}');
  assert.deepEqual(message, { type: 'status', percentDone: 1, filesDone: 3 });
});

void test('a summary carries the snapshot id and the only uploaded-bytes figure restic gives', () => {
  const message = parseResticMessage(
    '{"message_type":"summary","data_added":60013212,"data_added_packed":60013423,' +
      '"total_files_processed":3,"total_bytes_processed":63000012,"snapshot_id":"db680012aa"}',
  );
  assert.deepEqual(message, {
    type: 'summary',
    snapshotId: 'db680012aa',
    dataAdded: 60013212,
    dataAddedPacked: 60013423,
    totalFilesProcessed: 3,
    totalBytesProcessed: 63000012,
  });
});

void test('exit_error carries the same code restic exits with', () => {
  assert.deepEqual(
    parseResticMessage('{"message_type":"exit_error","code":12,"message":"Fatal: wrong password or no key found"}'),
    { type: 'exit-error', code: 12, message: 'Fatal: wrong password or no key found' },
  );
});

void test('an error frame is decoded from its nested error object', () => {
  assert.deepEqual(
    parseResticMessage('{"message_type":"error","error":{"message":"denied"},"during":"archival","item":"C:/x"}'),
    { type: 'error', message: 'denied', during: 'archival', item: 'C:/x' },
  );
});

void test('a plain warning line is not a message — restic writes those even in --json mode', () => {
  assert.equal(parseResticMessage('C:/nope does not exist, skipping'), undefined);
  assert.equal(parseResticMessage(''), undefined);
  assert.equal(parseResticMessage('{"broken'), undefined);
});

void test('an unknown message type is carried, never thrown on', () => {
  // restic adds message types between releases; one of them must not end a running backup.
  assert.deepEqual(parseResticMessage('{"message_type":"verbose_status","action":"unchanged"}'), {
    type: 'other',
    messageType: 'verbose_status',
  });
});

// ── exit codes ───────────────────────────────────────────────────────────────

void test('exit 3 means the snapshot WAS created — a non-elevated Windows run is not a failure', () => {
  const verdict = classifyResticExit({ code: 3 });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.incomplete, true);
});

void test('exit 3 explains itself in the terms of the platform that produced it', () => {
  // Seen live 2026-09-08: a Linux machine's own restore point reported "on Windows that means the
  // files the system holds open. Run elevated for a VSS snapshot" — advice for a mechanism that
  // does not exist on Linux, about a cause that was not the cause. The remedy there is a readable
  // path (or `setcap cap_dac_read_search` on restic), so the sentence must not send anyone hunting
  // for VSS.
  const linux = classifyResticExit({ code: 3, os: 'linux' });
  assert.ok(!linux.message.includes('VSS'), linux.message);
  assert.ok(!linux.message.includes('Windows'), linux.message);
  // No cause is asserted without evidence: with no restic error text to go on, the sentence stays
  // neutral. The permission wording needs `errorSamples` that all say so — see the test below.
  assert.doesNotMatch(linux.message, /permission/i);

  const windows = classifyResticExit({ code: 3, os: 'windows' });
  assert.match(windows.message, /VSS/);

  // An ALREADY-elevated run must not be told to elevate. Seen live 2026-09-21: the first successful
  // VSS run on Workstation (2,253 unreadable files down to 170) still ended with "Run elevated for a VSS
  // snapshot", i.e. advice it had already taken — which reads as though elevation had done nothing.
  const elevated = classifyResticExit({ code: 3, os: 'windows', useFsSnapshot: true });
  assert.ok(!/Run elevated/i.test(elevated.message), elevated.message);
  assert.equal(elevated.ok, true);
  assert.equal(elevated.incomplete, true);

  // Both are still the same verdict: the snapshot exists.
  for (const verdict of [linux, windows]) {
    assert.equal(verdict.ok, true);
    assert.equal(verdict.incomplete, true);
  }
});

void test('exit 0 is a clean restore point', () => {
  assert.deepEqual(classifyResticExit({ code: 0 }).ok, true);
  assert.equal(classifyResticExit({ code: 0 }).incomplete, false);
});

void test('a VSS refusal is its own failure kind, because it has a remedy', () => {
  const verdict = classifyResticExit({
    code: 1,
    exitMessage:
      'VSS error: The caller does not have sufficient backup privileges or is not an administrator: E_ACCESSDENIED',
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.failure, 'vss-denied');
});

void test('the documented exit codes map to actionable kinds', () => {
  assert.equal(classifyResticExit({ code: 10 }).failure, 'repo-missing');
  assert.equal(classifyResticExit({ code: 11 }).failure, 'repo-locked');
  assert.equal(classifyResticExit({ code: 12 }).failure, 'wrong-password');
  assert.equal(classifyResticExit({ code: 1, exitMessage: 'boom' }).failure, 'fatal');
  assert.equal(classifyResticExit({ code: null, spawnFailed: true }).failure, 'spawn-failed');
});

// ── restore points ───────────────────────────────────────────────────────────

void test('snapshots decode newest-first with the no-vss flag surfaced', () => {
  const points = parseRestorePoints(
    JSON.stringify([
      {
        time: '2026-08-14T06:34:20.0798263+02:00',
        paths: ['C:\\'],
        hostname: 'Workstation',
        tags: ['seed', 'no-vss'],
        id: 'aaaa1111bbbb2222',
        short_id: 'aaaa1111',
        summary: { total_bytes_processed: 3000012, total_files_processed: 2 },
      },
      {
        time: '2026-08-16T06:34:31.9476797+02:00',
        paths: ['C:\\'],
        hostname: 'Workstation',
        id: 'cccc3333dddd4444',
        short_id: 'cccc3333',
      },
    ]),
  );
  assert.equal(points.length, 2);
  assert.equal(points[0]?.shortId, 'cccc3333');
  assert.equal(points[0]?.at, '2026-08-16T04:34:31.947Z');
  // restic omits `tags` entirely when there are none — absent must read as "no tags", not a throw.
  assert.deepEqual(points[0]?.tags, []);
  assert.equal(points[0]?.vssMissing, false);
  assert.equal(points[1]?.vssMissing, true);
  assert.equal(points[1]?.sizeBytes, 3000012);
});

void test('unparseable snapshot output is an empty list, not a crash', () => {
  assert.deepEqual(parseRestorePoints(''), []);
  assert.deepEqual(parseRestorePoints('not json'), []);
  assert.deepEqual(parseRestorePoints('{"error":"x"}'), []);
});

// ── the run pipeline ─────────────────────────────────────────────────────────

/**
 * A fake restic process. `script` lines are fed to the parser exactly as the real spawner feeds
 * them; `exit` settles the run. `stop()` records the call and settles with a Windows-style kill so
 * the outcome path for an interrupted run is the one under test.
 */
function fakeSpawn(script: string[], exit: { code: number | null; signal?: NodeJS.Signals }): {
  spawn: ResticSpawn;
  stops: number;
} {
  const state = { stops: 0 };
  const spawn: ResticSpawn = (_spec, onLine) => {
    let settle: (outcome: { code: number | null; signal: NodeJS.Signals | null }) => void = () => undefined;
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      settle = resolve;
    });
    queueMicrotask(() => {
      for (const line of script) onLine(line);
      if (state.stops === 0) settle({ code: exit.code, signal: exit.signal ?? null });
    });
    return {
      done,
      pid: 4242,
      stop() {
        state.stops += 1;
        settle({ code: null, signal: 'SIGKILL' });
      },
    };
  };
  return { spawn, stops: state.stops };
}

void test('a completed run reports the snapshot, the uploaded bytes and live progress', async () => {
  const { spawn } = fakeSpawn(
    [
      'C:/nope does not exist, skipping',
      '{"message_type":"status","percent_done":0.5,"files_done":1,"bytes_done":100,"total_bytes":200,"current_files":["C:/a.bin"]}',
      '{"message_type":"summary","data_added_packed":1234,"total_bytes_processed":200,"total_files_processed":2,"snapshot_id":"snap1"}',
    ],
    { code: 0 },
  );
  const frames: MachineBackupProgress[] = [];
  const run = new ResticRunner({ binary: 'restic', spawn }).backup({
    machineId: 'm1',
    runId: 'r1',
    args: { sourcePaths: [ROOT], os: 'linux' },
    env: {},
    onProgress: (frame) => frames.push(frame),
  });
  const outcome = await run.done;

  assert.equal(outcome.ok, true);
  assert.equal(outcome.snapshotId, 'snap1');
  assert.equal(outcome.uploadedBytes, 1234);
  assert.equal(outcome.processedFiles, 2);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.phase, 'uploading');
  assert.equal(frames[0]?.currentFile, 'C:/a.bin');
  // The plain warning belongs in the log tail, not the parser.
  assert.ok(outcome.logTail.some((line) => line.includes('does not exist')));
});

void test('a run reporting no bytes yet is scanning, not a stalled upload', async () => {
  const { spawn } = fakeSpawn(['{"message_type":"status","percent_done":0,"total_files":0}'], { code: 0 });
  const frames: MachineBackupProgress[] = [];
  await new ResticRunner({ binary: 'restic', spawn }).backup({
    machineId: 'm1',
    runId: 'r1',
    args: { sourcePaths: [ROOT], os: 'linux' },
    env: {},
    onProgress: (frame) => frames.push(frame),
  }).done;
  assert.equal(frames[0]?.phase, 'scanning');
});

void test('a stopped run is not a failure, and never claims a snapshot', async () => {
  const { spawn } = fakeSpawn(
    ['{"message_type":"status","percent_done":0.2,"bytes_done":50}'],
    { code: 0 },
  );
  const run = new ResticRunner({ binary: 'restic', spawn }).backup({
    machineId: 'm1',
    runId: 'r1',
    args: { sourcePaths: [ROOT], os: 'linux' },
    env: {},
  });
  run.stop('quota-brake');
  const outcome = await run.done;

  assert.equal(outcome.stopped, 'quota-brake');
  assert.equal(outcome.ok, false);
  assert.equal(outcome.snapshotId, undefined);
  assert.equal(outcome.failure, undefined, 'a deliberate stop is not a failure kind');
  assert.match(outcome.message, /allowance/);
});

void test('a stop that loses the race does not hide a restore point that really exists', async () => {
  // The child exits 0 with a committed snapshot; the stop arrives while the outcome is still being
  // assembled. Reporting that as "paused" would tell the user nothing can be restored when it can.
  const { spawn } = fakeSpawn(['{"message_type":"summary","snapshot_id":"snap4"}'], { code: 0 });
  const run = new ResticRunner({ binary: 'restic', spawn }).backup({
    machineId: 'm1',
    runId: 'r1',
    args: { sourcePaths: [ROOT], os: 'linux' },
    env: {},
  });
  await Promise.resolve();
  run.stop('paused');
  const outcome = await run.done;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.snapshotId, 'snap4');
  assert.equal(outcome.stopped, undefined);
});

void test('an abort signal stops the run — a backup never outlives its daemon', async () => {
  const { spawn } = fakeSpawn([], { code: 0 });
  const controller = new AbortController();
  const run = new ResticRunner({ binary: 'restic', spawn }).backup({
    machineId: 'm1',
    runId: 'r1',
    args: { sourcePaths: [ROOT], os: 'linux' },
    env: {},
    abortSignal: controller.signal,
  });
  controller.abort();
  assert.equal((await run.done).stopped, 'shutdown');
});

void test('exit 3 keeps the snapshot: a non-elevated Windows run still produces a restore point', async () => {
  const { spawn } = fakeSpawn(
    [
      '{"message_type":"error","error":{"message":"denied"},"item":"C:/Windows/x"}',
      '{"message_type":"summary","snapshot_id":"snap2","data_added_packed":9}',
      '{"message_type":"exit_error","code":3,"message":"Warning: at least one source file could not be read"}',
    ],
    { code: 3 },
  );
  const outcome = await new ResticRunner({ binary: 'restic', spawn }).backup({
    machineId: 'm1',
    runId: 'r1',
    args: { sourcePaths: [ROOT], os: 'linux' },
    env: {},
  }).done;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.incomplete, true);
  assert.equal(outcome.snapshotId, 'snap2');
  assert.equal(outcome.errors, 1);
});

void test('a failed run never carries a snapshot id, even if restic printed one', async () => {
  const { spawn } = fakeSpawn(
    [
      '{"message_type":"summary","snapshot_id":"snap3"}',
      '{"message_type":"exit_error","code":1,"message":"Fatal: unable to open repository"}',
    ],
    { code: 1 },
  );
  const outcome = await new ResticRunner({ binary: 'restic', spawn }).backup({
    machineId: 'm1',
    runId: 'r1',
    args: { sourcePaths: [ROOT], os: 'linux' },
    env: {},
  }).done;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.snapshotId, undefined);
  assert.match(outcome.message, /unable to open repository/);
});

// ── naming helpers ───────────────────────────────────────────────────────────

void test('a machine name slugifies to a repo path', () => {
  assert.equal(slugifyMachineName('Workstation (Windows)'), 'workstation-windows');
  assert.equal(defaultRepoPathFor('Workstation (Windows)'), 'machine-backups/workstation-windows');
});

void test('a name with no ASCII alphanumerics does not collapse every machine onto one slug', () => {
  const a = slugifyMachineName('写真', 'aaaaaaaa-1111');
  const b = slugifyMachineName('Фото', 'bbbbbbbb-2222');
  assert.notEqual(a, b);
});

void test('sourcePathsOverlap catches containment in both directions', () => {
  assert.equal(sourcePathsOverlap(ABS('data'), ABS('data/photos')), true);
  assert.equal(sourcePathsOverlap(ABS('data/photos'), ABS('data')), true);
  assert.equal(sourcePathsOverlap(ABS('data'), ABS('database')), false);
});

// ── the manager ──────────────────────────────────────────────────────────────

const managerRoots: string[] = [];

after(() => {
  for (const root of managerRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function openManager(): Promise<MachineBackupManager> {
  const root = mkdtempSync(join(tmpdir(), 'lowscramble-backup-cfg-'));
  managerRoots.push(root);
  const settings = await SettingsStore.open({ root, logger: () => undefined });
  return new MachineBackupManager({ settings });
}

void test('a machine round-trips through device settings with the settled defaults', async () => {
  const manager = await openManager();
  const machine = await manager.create({
    displayName: 'Workstation (Windows)',
    os: 'windows',
    sourcePaths: ['C:/'],
  });
  assert.equal(machine.repoPath, 'machine-backups/workstation-windows');
  assert.deepEqual(machine.retention, DEFAULT_RETENTION);
  assert.equal(machine.dailyBudgetBytes, DEFAULT_DAILY_BUDGET_BYTES);
  assert.deepEqual(machine.executor, { kind: 'self' });
  assert.equal(manager.list().length, 1);
  assert.equal(manager.require(machine.id).displayName, 'Workstation (Windows)');
});

void test('a filesystem root is a legal source — capturing C:/ is the whole feature', async () => {
  const manager = await openManager();
  const machine = await manager.create({ displayName: 'Whole disk', os: 'linux', sourcePaths: ['/'] });
  assert.equal(machine.sourcePaths.length, 1);
});

void test('burst settings store what was given, and a machine without them stays without them', async () => {
  const manager = await openManager();
  const machine = await manager.create({
    displayName: 'Workstation (Windows)',
    os: 'windows',
    sourcePaths: [ROOT],
    burstWindowMinutes: 45,
    burstReserveBytes: 3 * 1024 ** 3,
  });
  assert.equal(machine.burstWindowMinutes, 45);
  assert.equal(machine.burstReserveBytes, 3 * 1024 ** 3);

  // 0 is the stored off-switch, not an absent value: writing it must switch the burst off and
  // leave nothing behind.
  const off = await manager.update(machine.id, { burstWindowMinutes: 0 });
  assert.equal(off.burstWindowMinutes, 0);
  const backOn = await manager.update(machine.id, { burstWindowMinutes: MAX_BURST_WINDOW_MINUTES });
  assert.equal(backOn.burstWindowMinutes, MAX_BURST_WINDOW_MINUTES);

  const plain = await manager.create({ displayName: 'Plain', os: 'linux', sourcePaths: [ABS('plain')] });
  assert.equal(plain.burstWindowMinutes, undefined);
  assert.equal(plain.burstReserveBytes, undefined);
});

void test('burst settings are refused, never clamped, outside their ranges', async () => {
  const manager = await openManager();
  for (const burstWindowMinutes of [MAX_BURST_WINDOW_MINUTES + 1, -1, 1.5]) {
    await assert.rejects(
      () =>
        manager.create({
          displayName: 'A',
          os: 'linux',
          sourcePaths: [ABS('a')],
          burstWindowMinutes,
        }),
      MachineBackupError,
    );
  }
  for (const burstReserveBytes of [MIN_RESERVE_BYTES - 1, 0, -1, 1.5]) {
    await assert.rejects(
      () =>
        manager.create({
          displayName: 'A',
          os: 'linux',
          sourcePaths: [ABS('a')],
          burstReserveBytes,
        }),
      MachineBackupError,
    );
  }

  // An update is the likelier way to smuggle a bad number in, so the same bounds hold there.
  const machine = await manager.create({ displayName: 'M', os: 'linux', sourcePaths: [ABS('m')] });
  for (const burstWindowMinutes of [MAX_BURST_WINDOW_MINUTES + 1, -1, 1.5]) {
    await assert.rejects(
      () => manager.update(machine.id, { burstWindowMinutes }),
      MachineBackupError,
    );
  }
  for (const burstReserveBytes of [MIN_RESERVE_BYTES - 1, 0]) {
    await assert.rejects(
      () => manager.update(machine.id, { burstReserveBytes }),
      MachineBackupError,
    );
  }
  // A refused patch must not have written anything.
  assert.equal(manager.require(machine.id).burstWindowMinutes, undefined);
  assert.equal(manager.require(machine.id).burstReserveBytes, undefined);
});

void test('an unknown machine id throws rather than returning an empty shape', async () => {
  const manager = await openManager();
  assert.throws(() => manager.require('nope'), MachineBackupNotFoundError);
  assert.equal(manager.get('nope'), undefined);
});

void test('two machines may not share a repository', async () => {
  const manager = await openManager();
  await manager.create({
    displayName: 'A',
    os: 'linux',
    sourcePaths: [ABS('a')],
    repoPath: 'machine-backups/shared',
  });
  await assert.rejects(
    () =>
      manager.create({
        displayName: 'B',
        os: 'linux',
        sourcePaths: [ABS('b')],
        repoPath: 'machine-backups/shared',
      }),
    MachineBackupError,
  );
});

void test('a repository outside machine-backups/ is refused at creation', async () => {
  const manager = await openManager();
  await assert.rejects(
    () =>
      manager.create({
        displayName: 'A',
        os: 'linux',
        sourcePaths: [ABS('a')],
        repoPath: 'vaults/photos',
      }),
    MachineBackupError,
  );
});

void test('the NAS case: homeserver executes, the NAS owns the snapshots', async () => {
  const manager = await openManager();
  const machine = await manager.create({
    displayName: 'Synology NAS',
    os: 'linux',
    sourcePaths: [ABS('mnt/nas/share')],
    executor: { kind: 'mounted', snapshotHost: 'nas', mountPath: ABS('mnt/nas') },
  });
  assert.equal(machine.executor.kind, 'mounted');
  assert.equal(machine.executor.kind === 'mounted' ? machine.executor.snapshotHost : '', 'nas');
});

void test('a mounted executor whose mount sits inside another machine\'s source is refused', async () => {
  // Those bytes would be uploaded twice against one account-wide daily allowance.
  const manager = await openManager();
  await manager.create({ displayName: 'homeserver', os: 'linux', sourcePaths: ['/'] });
  await assert.rejects(
    () =>
      manager.create({
        displayName: 'Synology NAS',
        os: 'linux',
        sourcePaths: [ABS('elsewhere')],
        executor: { kind: 'mounted', snapshotHost: 'nas', mountPath: ABS('mnt/nas') },
      }),
    MachineBackupError,
  );
});

void test('a mounted executor is allowed when the owning machine already excludes the mount', async () => {
  // Found live 2026-09-08: this is the STANDARD way to set a machine up to host a `mounted`
  // executor for something reached through it (homeserver backing up the NAS it mounts) — excluding
  // the mount from its own whole-machine source is the normal preparation step, not a coincidence
  // to be suspicious of. The guard's job is to catch the bytes ACTUALLY being walked twice, not to
  // refuse the one configuration that proves they are not.
  const manager = await openManager();
  await manager.create({
    displayName: 'homeserver',
    os: 'linux',
    sourcePaths: ['/'],
    excludes: [ABS('mnt/nas')],
  });
  const nas = await manager.create({
    displayName: 'Synology NAS',
    os: 'linux',
    sourcePaths: [ABS('elsewhere')],
    executor: { kind: 'mounted', snapshotHost: 'nas', mountPath: ABS('mnt/nas/share') },
  });
  assert.equal(nas.executor.kind, 'mounted');
});

void test('a narrower exclude does not cover a wider mount path — still refused', async () => {
  // The inverse of the case above: excluding only the SUBFOLDER does not prove the rest of the
  // mount is safe. Directional on purpose — see `pathIsWithin`'s own doc.
  const manager = await openManager();
  await manager.create({
    displayName: 'homeserver',
    os: 'linux',
    sourcePaths: ['/'],
    excludes: [ABS('mnt/nas/share/only-this-subfolder')],
  });
  await assert.rejects(
    () =>
      manager.create({
        displayName: 'Synology NAS',
        os: 'linux',
        sourcePaths: [ABS('elsewhere')],
        executor: { kind: 'mounted', snapshotHost: 'nas', mountPath: ABS('mnt/nas/share') },
      }),
    MachineBackupError,
  );
});

void test('the pause switch is an ordinary update, and nothing else changes', async () => {
  const manager = await openManager();
  const machine = await manager.create({ displayName: 'A', os: 'linux', sourcePaths: [ABS('a')] });
  const paused = await manager.update(machine.id, { enabled: false });
  assert.equal(paused.enabled, false);
  assert.deepEqual(paused.sourcePaths, machine.sourcePaths);
  assert.equal(paused.repoPath, machine.repoPath);
});

void test('removing a machine drops the configuration and says nothing about the repository', async () => {
  const manager = await openManager();
  const machine = await manager.create({ displayName: 'A', os: 'linux', sourcePaths: [ABS('a')] });
  await manager.remove(machine.id);
  assert.equal(manager.list().length, 0);
});

void test('recordRun persists the window counter, and an unmeasured run never erases it', async () => {
  // Regression: the per-window spending counter was in-memory only, so a daemon restart handed the
  // machine a second full `dailyBudgetBytes` inside the same window — and a restart is exactly what
  // a braked seed lives through.
  const manager = await openManager();
  const machine = await manager.create({ displayName: 'W', os: 'linux', sourcePaths: [ABS('w')] });
  const run = {
    id: 'r1',
    machineId: machine.id,
    startedAt: '2026-08-16T10:00:00.000Z',
    finishedAt: '2026-08-16T11:00:00.000Z',
    phase: 'stopped' as const,
    ok: false,
    stopped: 'quota-brake' as const,
    errors: 0,
    message: 'budget spent',
  };

  await manager.recordRun(machine.id, run, { resetAt: 1_800_000_000_000, bytes: 40 * 1024 ** 3 });
  assert.deepEqual(manager.require(machine.id).windowSpend, {
    resetAt: 1_800_000_000_000,
    bytes: 40 * 1024 ** 3,
  });

  // A run that moved nothing measurable passes no counter — and must LEAVE the stored one alone
  // rather than reset the window's tally to zero.
  await manager.recordRun(machine.id, { ...run, id: 'r2' });
  assert.deepEqual(manager.require(machine.id).windowSpend, {
    resetAt: 1_800_000_000_000,
    bytes: 40 * 1024 ** 3,
  });
});

void test('recordRun sets firstSnapshotAt once, and only when a snapshot was committed', async () => {
  const manager = await openManager();
  const machine = await manager.create({ displayName: 'A', os: 'linux', sourcePaths: [ABS('a')] });

  // A stopped run commits nothing, however many bytes it uploaded.
  await manager.recordRun(machine.id, {
    id: 'r1',
    machineId: machine.id,
    startedAt: '2026-08-16T10:00:00.000Z',
    finishedAt: '2026-08-16T11:00:00.000Z',
    phase: 'stopped',
    ok: false,
    stopped: 'quota-brake',
    uploadedBytes: 50 * 1024 ** 3,
    errors: 0,
    message: 'budget spent',
  });
  assert.equal(manager.isRecoverable(machine.id), false);
  assert.equal(manager.require(machine.id).firstSnapshotAt, undefined);

  await manager.recordRun(machine.id, {
    id: 'r2',
    machineId: machine.id,
    startedAt: '2026-08-17T10:00:00.000Z',
    finishedAt: '2026-08-17T12:00:00.000Z',
    phase: 'done',
    ok: true,
    snapshotId: 'abc',
    errors: 0,
    message: 'Restore point created.',
  });
  assert.equal(manager.isRecoverable(machine.id), true);
  assert.equal(manager.require(machine.id).firstSnapshotAt, '2026-08-17T12:00:00.000Z');

  // A later snapshot answers "when was the last restore point", a different question.
  await manager.recordRun(machine.id, {
    id: 'r3',
    machineId: machine.id,
    startedAt: '2026-08-18T10:00:00.000Z',
    finishedAt: '2026-08-18T10:05:00.000Z',
    phase: 'done',
    ok: true,
    snapshotId: 'def',
    errors: 0,
    message: 'Restore point created.',
  });
  assert.equal(manager.require(machine.id).firstSnapshotAt, '2026-08-17T12:00:00.000Z');
});

void test('a first run that lost its shadow copy keeps its snapshot id but does not make the machine recoverable', async () => {
  const manager = await openManager();
  const machine = await manager.create({ displayName: 'A', os: 'windows', sourcePaths: [ABS('a')] });
  await manager.recordRun(machine.id, {
    id: 'r1',
    machineId: machine.id,
    startedAt: '2026-12-27T19:25:00.000Z',
    finishedAt: '2026-12-28T03:16:00.000Z',
    phase: 'error',
    ok: false,
    incomplete: true,
    snapshotId: 'abc',
    errors: 4_000,
    message: 'lost',
  });
  assert.equal(manager.require(machine.id).firstSnapshotAt, undefined);
  assert.equal(manager.require(machine.id).lastRun?.snapshotId, 'abc');
  assert.deepEqual(manager.require(machine.id).damagedSnapshots, ['abc']);
});

void test('damaged snapshot ids are remembered past the next good run, once each, and not cut at 50', async () => {
  const manager = await openManager();
  const machine = await manager.create({ displayName: 'A', os: 'windows', sourcePaths: [ABS('a')] });
  const record = async (n: number, ok: boolean): Promise<void> =>
    manager.recordRun(machine.id, {
      id: `r${String(n)}`,
      machineId: machine.id,
      startedAt: '2026-12-27T19:25:00.000Z',
      phase: ok ? 'done' : 'error',
      ok,
      snapshotId: `snap${String(n)}`,
      errors: 0,
      message: '',
    });
  await record(1, false);
  await record(1, false);
  await record(2, true);
  assert.deepEqual(manager.require(machine.id).damagedSnapshots, ['snap1']);
  // An id that falls off the list would make its snapshot count as good again.
  for (let n = 3; n < 60; n += 1) await record(n, false);
  const kept = manager.require(machine.id).damagedSnapshots ?? [];
  assert.equal(kept.length, 58);
  assert.equal(kept[0], 'snap1');
});

void test('a snapshot nobody could verify goes on its own list; only one missing from a listing is dropped', async () => {
  const manager = await openManager();
  const machine = await manager.create({ displayName: 'A', os: 'windows', sourcePaths: [ABS('a')] });
  const record = async (snapshotId: string | undefined, ok: boolean, unverified: boolean): Promise<void> =>
    manager.recordRun(
      machine.id,
      {
        id: 'r',
        machineId: machine.id,
        startedAt: '2026-12-27T19:25:00.000Z',
        phase: ok ? 'done' : 'error',
        ok,
        ...(snapshotId !== undefined ? { snapshotId } : {}),
        errors: 0,
        message: '',
      },
      undefined,
      unverified,
    );
  const lists = (): unknown[] => {
    const m = manager.require(machine.id);
    return [m.damagedSnapshots, m.unverifiedSnapshots];
  };
  await record('aaaaaaaa', false, false);
  await record('bbbbbbbb', true, true);
  await record('cccccccc', true, false);
  await record(undefined, true, true);
  assert.deepEqual(lists(), [['aaaaaaaa'], ['bbbbbbbb']]);
  // Unverified is still good: it makes the machine recoverable.
  assert.notEqual(manager.require(machine.id).firstSnapshotAt, undefined);

  // `dddddddd` was recorded while the listing was under way, so the listing cannot know it.
  const known = ['aaaaaaaa', 'bbbbbbbb'];
  await record('dddddddd', false, false);
  await manager.dropMissingSnapshots(machine.id, known, [`aaaaaaaa${'0'.repeat(56)}`, 'cccccccc']);
  assert.deepEqual(lists(), [['aaaaaaaa', 'dddddddd'], undefined]);
  // An empty answer is no proof that everything is gone.
  await manager.dropMissingSnapshots(machine.id, known, []);
  assert.deepEqual(lists(), [['aaaaaaaa', 'dddddddd'], undefined]);
});

void test('damaged snapshot ids survive a restart; a file without them, or with rubbish, still loads', () => {
  const load = (ids?: unknown): string[] | undefined => {
    const lists = ids !== undefined ? { damagedSnapshots: ids, unverifiedSnapshots: ids } : {};
    const { doc } = loadDevice({ machineBackups: [{ ...STORED, ...lists }] });
    assert.equal(doc.machineBackups.length, 1);
    assert.deepEqual(doc.machineBackups[0]?.unverifiedSnapshots, doc.machineBackups[0]?.damagedSnapshots);
    return doc.machineBackups[0]?.damagedSnapshots;
  };
  assert.deepEqual(load(['a1b2c3d4', 7, 'x', 'ffffffffffffffff']), ['a1b2c3d4', 'ffffffffffffffff']);
  assert.equal(load(Array.from({ length: 1_200 }, (_, i) => `abcd${String(i).padStart(4, '0')}`))?.length, 1_000);
  for (const value of [undefined, 'no list', []]) assert.equal(load(value), undefined);
});

void test('restic saying it could not create the shadow copy is flagged, however late it says so', async () => {
  const error = (message: string): string => JSON.stringify({ message_type: 'error', error: { message }, during: 'archival', item: 'C:\\' });
  const outcomeOf = async (lines: string[]): Promise<ResticBackupOutcome> =>
    new ResticRunner({ binary: 'restic', spawn: fakeSpawn([...lines, '{"message_type":"summary","snapshot_id":"snap1"}'], { code: 3 }).spawn })
      .backup({ machineId: 'm1', runId: 'r1', args: { sourcePaths: [ROOT], os: 'windows', useFsSnapshot: true }, env: {} }).done;
  const noise = Array.from({ length: 60 }, () => error('open C:\\x: Access is denied.'));
  assert.equal((await outcomeOf([...noise, error('failed to create snapshot for [c:\\]: VSS error')])).shadowCopyFailed, true);
  assert.equal((await outcomeOf(noise)).shadowCopyFailed, undefined);
});

void test('the seed total survives restarts, and stops growing once there is a restore point', async () => {
  // A 600 GB seed spans a fortnight of daemon restarts; an in-memory sum would reset on every one
  // and the card would claim the capture had barely begun.
  const manager = await openManager();
  const machine = await manager.create({ displayName: 'A', os: 'linux', sourcePaths: [ABS('a')] });

  await manager.recordRun(machine.id, {
    id: 'r1',
    machineId: machine.id,
    startedAt: '2026-08-16T10:00:00.000Z',
    finishedAt: '2026-08-16T11:00:00.000Z',
    phase: 'stopped',
    ok: false,
    stopped: 'quota-brake',
    uploadedBytes: 60 * 1024 ** 3,
    errors: 0,
    message: 'budget spent',
  });
  await manager.recordRun(machine.id, {
    id: 'r2',
    machineId: machine.id,
    startedAt: '2026-08-17T10:00:00.000Z',
    finishedAt: '2026-08-17T11:00:00.000Z',
    phase: 'stopped',
    ok: false,
    stopped: 'quota-brake',
    uploadedBytes: 8 * 1024 ** 3,
    errors: 0,
    message: 'budget spent',
  });
  assert.equal(manager.require(machine.id).seedUploadedBytes, 68 * 1024 ** 3);

  // The run that finally lands the snapshot still counts — those bytes were part of the seed.
  await manager.recordRun(machine.id, {
    id: 'r3',
    machineId: machine.id,
    startedAt: '2026-08-18T10:00:00.000Z',
    finishedAt: '2026-08-18T11:00:00.000Z',
    phase: 'done',
    ok: true,
    snapshotId: 'abc',
    uploadedBytes: 2 * 1024 ** 3,
    errors: 0,
    message: 'Restore point created.',
  });
  assert.equal(manager.require(machine.id).seedUploadedBytes, 70 * 1024 ** 3);

  // From here the honest reading is the restore-point date, so the seed figure is frozen.
  await manager.recordRun(machine.id, {
    id: 'r4',
    machineId: machine.id,
    startedAt: '2026-08-19T10:00:00.000Z',
    finishedAt: '2026-08-19T10:05:00.000Z',
    phase: 'done',
    ok: true,
    snapshotId: 'def',
    uploadedBytes: 5 * 1024 ** 3,
    errors: 0,
    message: 'Restore point created.',
  });
  assert.equal(manager.require(machine.id).seedUploadedBytes, 70 * 1024 ** 3);
});

void test('recordRun for a machine removed mid-run is a no-op, not a throw', async () => {
  const manager = await openManager();
  await manager.recordRun('gone', {
    id: 'r1',
    machineId: 'gone',
    startedAt: '2026-08-16T10:00:00.000Z',
    phase: 'error',
    ok: false,
    errors: 1,
    message: 'x',
  });
});

// ── settings migration ───────────────────────────────────────────────────────

const STORED: MachineBackup = {
  id: 'm1',
  displayName: 'Workstation (Windows)',
  os: 'windows',
  repoPath: 'machine-backups/workstation-windows',
  sourcePaths: [WINDOWS ? 'C:\\' : '/'],
  excludes: [],
  enabled: true,
  dailyBudgetBytes: DEFAULT_DAILY_BUDGET_BYTES,
  reserveBytes: 2 * 1024 ** 3,
  retention: DEFAULT_RETENTION,
  executor: { kind: 'self' },
  createdAt: '2026-08-16T10:00:00.000Z',
  updatedAt: '2026-08-16T10:00:00.000Z',
};

function loadDevice(extra: Record<string, unknown>): ReturnType<typeof loadDeviceDocument> {
  return loadDeviceDocument(
    { schemaVersion: DEVICE_SETTINGS_SCHEMA_VERSION, deviceId: 'd1', deviceName: 'host', folderPairs: {}, ...extra },
    { now: '2026-08-16T00:00:00.000Z', hostname: 'host' },
  );
}

void test('a pre-v4 device document loads with an empty machine list', () => {
  const { doc, report } = loadDeviceDocument(
    { schemaVersion: 3, deviceId: 'd1', deviceName: 'host', folderPairs: {} },
    { now: '2026-08-16T00:00:00.000Z', hostname: 'host' },
  );
  assert.equal(report.migrated, true);
  assert.equal(doc.schemaVersion, DEVICE_SETTINGS_SCHEMA_VERSION);
  assert.deepEqual(doc.machineBackups, []);
});

void test('machine backups survive a load round trip', () => {
  const { doc } = loadDevice({ machineBackups: [STORED] });
  assert.equal(doc.machineBackups.length, 1);
  assert.equal(doc.machineBackups[0]?.repoPath, 'machine-backups/workstation-windows');
  assert.equal(doc.machineBackups[0]?.retention.keepDaily, 3);
});

void test('the seed total round-trips, and an unusable one only costs the progress bar', () => {
  const kept = loadDevice({ machineBackups: [{ ...STORED, seedUploadedBytes: 68 * 1024 ** 3 }] });
  assert.equal(kept.doc.machineBackups[0]?.seedUploadedBytes, 68 * 1024 ** 3);

  // Nothing decides anything on this figure, so a broken one is dropped without a repair line —
  // the machine itself is untouched and the next run's bytes start the count again.
  const broken = loadDevice({ machineBackups: [{ ...STORED, seedUploadedBytes: -1 }] });
  assert.equal(broken.doc.machineBackups.length, 1);
  assert.equal(broken.doc.machineBackups[0]?.seedUploadedBytes, undefined);
});

void test('the window counter round-trips, and a half-readable one is dropped rather than half-believed', () => {
  const spend = { resetAt: 1_800_000_000_000, bytes: 40 * 1024 ** 3 };
  const kept = loadDevice({ machineBackups: [{ ...STORED, windowSpend: spend }] });
  assert.deepEqual(kept.doc.machineBackups[0]?.windowSpend, spend);

  // A count with no reset time cannot say which window it belongs to; carrying it into the wrong
  // one would hold a machine that has spent nothing, so it goes.
  const noReset = loadDevice({ machineBackups: [{ ...STORED, windowSpend: { bytes: 40 } }] });
  assert.equal(noReset.doc.machineBackups.length, 1);
  assert.equal(noReset.doc.machineBackups[0]?.windowSpend, undefined);
  assert.ok(noReset.report.repairs.some((line) => line.includes('windowSpend')));

  const junk = loadDevice({ machineBackups: [{ ...STORED, windowSpend: 'yesterday' }] });
  assert.equal(junk.doc.machineBackups[0]?.windowSpend, undefined);

  // Zero is a legitimate count — a window that opened and has had nothing charged to it yet.
  const zero = loadDevice({
    machineBackups: [{ ...STORED, windowSpend: { resetAt: 1_800_000_000_000, bytes: 0 } }],
  });
  assert.deepEqual(zero.doc.machineBackups[0]?.windowSpend, { resetAt: 1_800_000_000_000, bytes: 0 });
});

void test('an unknown os drops the machine rather than guessing which files to exclude', () => {
  const { doc, report } = loadDevice({ machineBackups: [{ ...STORED, os: 'plan9' }] });
  assert.equal(doc.machineBackups.length, 0);
  assert.ok(report.repairs.some((line) => line.includes('unknown os')));
});

void test('a repo path pointing outside machine-backups/ drops the machine', () => {
  const { doc, report } = loadDevice({ machineBackups: [{ ...STORED, repoPath: 'vaults/photos' }] });
  assert.equal(doc.machineBackups.length, 0);
  assert.ok(report.repairs.some((line) => line.includes('machine-backups')));
});

void test('a retention that keeps nothing is repaired to the default, not obeyed', () => {
  const { doc, report } = loadDevice({
    machineBackups: [{ ...STORED, retention: { keepDaily: 0, keepWeekly: 0 } }],
  });
  assert.deepEqual(doc.machineBackups[0]?.retention, DEFAULT_RETENTION);
  assert.ok(report.repairs.some((line) => line.includes('kept no snapshots')));
});

void test('a stored brake floor below the enforceable minimum is raised, never obeyed', () => {
  // The other half of the `reserveBytes: 0` defect: the control API used to accept a zero (or a
  // token 100 MB) reserve, so a document written by such a build carries a guard the brake cannot
  // enforce — it samples the account's allowance once a minute, and 100 MB is a fifth of what one
  // sample interval uploads. Nothing re-validates a field that is never edited again, so the loader
  // is the only place that can heal it. Raised, never lowered.
  const { doc, report } = loadDevice({
    machineBackups: [{ ...STORED, reserveBytes: 100 * 1024 ** 2, dailyBudgetBytes: 1024 ** 2 }],
  });
  assert.equal(doc.machineBackups[0]?.reserveBytes, MIN_RESERVE_BYTES);
  assert.equal(doc.machineBackups[0]?.dailyBudgetBytes, MIN_DAILY_BUDGET_BYTES);
  assert.ok(report.repairs.some((line) => line.includes('reserveBytes')));
  assert.ok(report.repairs.some((line) => line.includes('dailyBudgetBytes')));

  // A zero was already read as "absent" by the loader's positive-integer rule; it must land on the
  // settled default rather than on the bare minimum.
  const zeroed = loadDevice({ machineBackups: [{ ...STORED, reserveBytes: 0 }] });
  assert.equal(zeroed.doc.machineBackups[0]?.reserveBytes, DEFAULT_RESERVE_BYTES);

  // And a machine configured above the floor keeps exactly what it was given.
  const raised = loadDevice({ machineBackups: [{ ...STORED, reserveBytes: 10 * 1024 ** 3 }] });
  assert.equal(raised.doc.machineBackups[0]?.reserveBytes, 10 * 1024 ** 3);
});

void test('burst settings survive a load round trip, and broken ones are repaired on the way in', () => {
  const kept = loadDevice({
    machineBackups: [{ ...STORED, burstWindowMinutes: 45, burstReserveBytes: 3 * 1024 ** 3 }],
  });
  assert.equal(kept.doc.machineBackups[0]?.burstWindowMinutes, 45);
  assert.equal(kept.doc.machineBackups[0]?.burstReserveBytes, 3 * 1024 ** 3);

  // 0 is the stored off-switch, not a missing value — positiveInt would have dropped it for being
  // zero, so the window reads through the non-negative check.
  const zeroed = loadDevice({ machineBackups: [{ ...STORED, burstWindowMinutes: 0 }] });
  assert.equal(zeroed.doc.machineBackups[0]?.burstWindowMinutes, 0);

  for (const burstWindowMinutes of [MAX_BURST_WINDOW_MINUTES + 1, -1, 1.5]) {
    const dropped = loadDevice({ machineBackups: [{ ...STORED, burstWindowMinutes }] });
    assert.equal(dropped.doc.machineBackups.length, 1);
    assert.equal(dropped.doc.machineBackups[0]?.burstWindowMinutes, undefined);
    assert.ok(dropped.report.repairs.some((line) => line.includes('invalid burstWindowMinutes')));
  }

  // Below the enforceable minimum is raised, never obeyed — the same sampling-interval argument as
  // the normal reserve. Above the byte ceiling, or not an integer at all, is dropped.
  const raised = loadDevice({ machineBackups: [{ ...STORED, burstReserveBytes: 100 * 1024 ** 2 }] });
  assert.equal(raised.doc.machineBackups[0]?.burstReserveBytes, MIN_RESERVE_BYTES);
  assert.ok(
    raised.report.repairs.some((line) =>
      line.includes('burstReserveBytes was below the enforceable minimum'),
    ),
  );

  const tooBig = loadDevice({ machineBackups: [{ ...STORED, burstReserveBytes: 2 * 1024 ** 4 }] });
  assert.equal(tooBig.doc.machineBackups[0]?.burstReserveBytes, undefined);
  assert.ok(tooBig.report.repairs.some((line) => line.includes('invalid burstReserveBytes')));
});

void test('an unusable id is reassigned, and the machine keeps its repository', () => {
  const { doc, report } = loadDevice({ machineBackups: [{ ...STORED, id: undefined }] });
  assert.equal(doc.machineBackups.length, 1);
  assert.equal(doc.machineBackups[0]?.repoPath, 'machine-backups/workstation-windows');
  assert.ok(report.repairs.some((line) => line.includes('no usable id')));
});

void test('a malformed mounted executor drops the machine instead of silently becoming self', () => {
  // Reinterpreting it as `self` would file the NAS's restore points under homeserver's hostname and
  // start a second, parallel snapshot chain.
  const { doc, report } = loadDevice({
    machineBackups: [{ ...STORED, executor: { kind: 'mounted', mountPath: ABS('mnt/nas') } }],
  });
  assert.equal(doc.machineBackups.length, 0);
  assert.ok(report.repairs.some((line) => line.includes('names no usable host')));
});

void test('an absent executor is read as "this machine runs it" — the rule of the feature', () => {
  const { doc } = loadDevice({ machineBackups: [{ ...STORED, executor: undefined }] });
  assert.deepEqual(doc.machineBackups[0]?.executor, { kind: 'self' });
});

void test('two machines stored against one repository keep only the first', () => {
  const { doc, report } = loadDevice({
    machineBackups: [STORED, { ...STORED, id: 'm2', displayName: 'Clone' }],
  });
  assert.equal(doc.machineBackups.length, 1);
  assert.equal(doc.machineBackups[0]?.id, 'm1');
  assert.ok(report.repairs.some((line) => line.includes('already used by another machine')));
});

void test('a run that lost its shadow copy keeps its snapshot id across a restart', () => {
  // Failed, yet restic did commit the snapshot: `incomplete` is what tells it from the case below.
  const { doc } = loadDevice({
    machineBackups: [
      {
        ...STORED,
        lastRun: {
          id: 'r1',
          machineId: 'm1',
          startedAt: '2026-12-27T19:25:00.000Z',
          phase: 'error',
          ok: false,
          incomplete: true,
          snapshotId: 'abc',
          errors: 4_000,
          message: 'lost',
        },
      },
    ],
  });
  assert.equal(doc.machineBackups[0]?.lastRun?.ok, false);
  assert.equal(doc.machineBackups[0]?.lastRun?.snapshotId, 'abc');
});

void test('a lastRun claiming a snapshot on a failed run has the id stripped', () => {
  // Otherwise a machine that never committed anything would read as recoverable.
  const { doc } = loadDevice({
    machineBackups: [
      {
        ...STORED,
        lastRun: {
          id: 'r1',
          machineId: 'm1',
          startedAt: '2026-08-16T10:00:00.000Z',
          phase: 'error',
          ok: false,
          snapshotId: 'abc',
          errors: 3,
          message: 'boom',
        },
      },
    ],
  });
  assert.equal(doc.machineBackups[0]?.lastRun?.snapshotId, undefined);
  assert.equal(doc.machineBackups[0]?.lastRun?.errors, 3);
});

void test('exit 3 on a non-Windows machine names the cause restic reported, not the one the platform usually has', () => {
  // Observed live 2026-10-01: 3,095 unreadable symlinks on the NAS machine were reported for two
  // weeks as "no permission to open" — they were `readlink` ENOENT from a Synology SFTP mount.
  const readlink = classifyResticExit({
    code: 3,
    os: 'linux',
    errorSamples: [
      'incomplete metadata for /mnt/nas/x/.bin/acorn: readlink /mnt/nas/x/.bin/acorn: no such file or directory',
    ],
  });
  assert.equal(readlink.ok, true);
  assert.equal(readlink.incomplete, true);
  assert.match(readlink.message, /symbolic links/);
  assert.doesNotMatch(readlink.message, /no permission/);

  const denied = classifyResticExit({
    code: 3,
    os: 'linux',
    errorSamples: ['open /etc/shadow: permission denied', 'lstat /root/x: permission denied'],
  });
  assert.match(denied.message, /no permission to open/);

  // A mixed or unrecognised set states no cause at all: the sample is capped, so a confident cause
  // drawn from some of the messages would be a guess about the rest.
  for (const errorSamples of [
    ['open /a: permission denied', 'readlink /b: no such file or directory'],
    ['something restic has never said before'],
    [],
  ]) {
    const neutral = classifyResticExit({ code: 3, os: 'linux', errorSamples });
    assert.doesNotMatch(neutral.message, /no permission|symbolic links/, neutral.message);
  }
  assert.doesNotMatch(classifyResticExit({ code: 3, os: 'linux' }).message, /no permission/);
});

// ── disk image argv ──────────────────────────────────────────────────────────────────────────────

void test('a partition image is read through --stdin-from-command with the exact argv', () => {
  assert.deepEqual(
    buildImageArgs({ device: '/dev/sda1', disk: 'sda', partition: 1, host: 'homeserver', runId: '0123abcd-ef01', prefix: ['elevate', '-n'] }),
    ['backup', '--json', '-o', 'rclone.connections=3', '--stdin-from-command', '--stdin-filename', 'disk-images/sda/sda1.img', '--tag', 'image', '--tag', 'disk:sda', '--tag', 'part:1', '--tag', 'run:0123abcd-ef01', '--host', 'homeserver', '--', 'elevate', '-n', 'nice', '-n', '19', 'cat', '/dev/sda1'],
  );
});

void test('the image argv has no dd and no of= operand and ends with the nice cat reader', () => {
  const bare = buildImageArgs({ device: '/dev/sda1', disk: 'sda', partition: 1 });
  assert.deepEqual(bare.slice(-6), ['--', 'nice', '-n', '19', 'cat', '/dev/sda1']);
  assert.ok(!bare.includes('dd') && !bare.some((a) => a.includes('of=')));
});

void test('image argv refuses a bad device, disk, partition, runId or prefix — naming the field — and "." / ".."', () => {
  const field = (f: string) => ({ name: 'MachineBackupError', field: f });
  for (const device of ['sda1', '/dev/', '/dev/../etc/passwd', '/dev/sda1 ; id', '/dev/sda1/x', '/dev/..', '/dev/.']) {
    assert.throws(() => buildImageArgs({ device, disk: 'sda', partition: 1 }), field('device'), device);
  }
  for (const disk of ['', 'sda/x', 'sda ', 'a,b', '..', '.']) {
    assert.throws(() => buildImageArgs({ device: '/dev/sda1', disk, partition: 1 }), field('disk'), disk);
  }
  for (const partition of [0, -1, 1.5, Number.NaN, 2 ** 53]) {
    assert.throws(() => buildImageArgs({ device: '/dev/sda1', disk: 'sda', partition }), field('partition'));
  }
  for (const runId of ['', 'short', '0123ABCD-ef01', 'not-a-run-id!']) {
    assert.throws(() => buildImageArgs({ device: '/dev/sda1', disk: 'sda', partition: 1, runId }), field('runId'));
  }
  for (const entry of ['', 'bad entry', 'a;b', '$(id)', 'x'.repeat(65)]) {
    assert.throws(() => buildImageArgs({ device: '/dev/sda1', disk: 'sda', partition: 1, prefix: [entry] }), field('prefix'));
  }
});

void test('recordProof stamps the time itself, survives a reload, and refuses what it cannot vouch for', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lowscramble-proof-cfg-'));
  managerRoots.push(root);
  const open = async (): Promise<MachineBackupManager> =>
    new MachineBackupManager({ settings: await SettingsStore.open({ root, logger: () => undefined }) });
  const first = await open();
  const machine = await first.create({ displayName: 'W', os: 'linux', sourcePaths: [ABS('w')] });

  const at = new Date('2026-11-16T10:00:00.000Z');
  const stored = await first.recordProof(
    machine.id,
    { tier: 'restored', ok: true, snapshotId: 'a1b2c3d4e5f60718', message: '3 files byte-exact' },
    at,
  );
  assert.equal(stored.at, at.toISOString());

  // A failure and a retention outcome written beside it must come back too (the loader used to
  // rebuild the machine from an allowlist that had never heard of `lastRetention`).
  await first.recordProof(machine.id, { tier: 'booted', ok: false, message: 'no login prompt' }, new Date('2026-11-16T11:00:00.000Z'));
  await first.recordRetention(machine.id, { at: '2026-11-16T09:00:00.000Z', ok: false, message: 'locked' });

  const second = await open();
  const reloaded = second.require(machine.id);
  assert.equal(reloaded.proofs?.length, 2);
  assert.deepEqual(reloaded.proofs?.map((p) => [p.tier, p.ok]), [['restored', true], ['booted', false]]);
  assert.deepEqual(reloaded.lastRetention, { at: '2026-11-16T09:00:00.000Z', ok: false, message: 'locked' });

  await assert.rejects(() => first.recordProof('ghost', { tier: 'readable', ok: false, message: 'x' }), MachineBackupNotFoundError);
  await assert.rejects(
    () => first.recordProof(machine.id, { tier: 'readable', ok: true, message: 'x' }),
    /restore point/,
  );
  assert.equal(second.require(machine.id).proofs?.length, 2, 'a refused proof must not be stored');
});
