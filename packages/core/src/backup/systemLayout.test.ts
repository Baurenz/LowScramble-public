/**
 * System-layout capture: the few kilobytes restic cannot hold.
 *
 * These are pure argv/text builders, so the tests pin the two things that actually matter: that no
 * command here can modify a disk, and that a dump missing a fact SAYS so rather than reading as
 * complete.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  LINUX_DISK_DISCOVERY,
  SYSTEM_LAYOUT_DIRNAME,
  parseDiskPaths,
  systemLayoutCommands,
  systemLayoutReadme,
  type SystemLayoutResult,
} from './systemLayout.js';

test('every layout command is READ-ONLY — none of them can modify a disk', () => {
  // The whole module runs `sudo` against block devices. A write-shaped flag reaching this list is
  // the one defect that could destroy the machine it is meant to help rebuild, so it is refused by
  // name rather than by review.
  const DESTRUCTIVE = [
    '--load-backup',
    '--restore',
    '--zap',
    '--zap-all',
    '--delete',
    '--new',
    '--change-name',
    'mkfs',
    'pvcreate',
    'vgcreate',
    'lvcreate',
    'vgremove',
    'lvremove',
    'dd',
    'wipefs',
  ];
  for (const os of ['linux', 'windows'] as const) {
    for (const command of systemLayoutCommands(os, { disks: ['/dev/sda'] })) {
      for (const arg of command.argv) {
        assert.ok(
          !DESTRUCTIVE.includes(arg),
          `${os}/${command.file} carries a destructive argument: ${arg}`,
        );
      }
      // sfdisk and sgdisk are the two that read AND write depending on the flag.
      if (command.argv.includes('sfdisk')) {
        assert.ok(command.argv.includes('--dump'), 'sfdisk must only ever be invoked to dump');
      }
    }
  }
});

test('parseDiskPaths reads real lsblk output and refuses anything else', () => {
  // Verbatim from the reference machine 2026-09-07 — two disks, which is itself why discovery
  // exists rather than a hardcoded /dev/sda.
  assert.deepEqual(parseDiskPaths('/dev/sda\n/dev/sdb\n'), ['/dev/sda', '/dev/sdb']);
  assert.deepEqual(parseDiskPaths(''), []);
  // This is the boundary where a string becomes an argv entry, so anything unexpected is dropped.
  assert.deepEqual(parseDiskPaths('sda\n--dump\n/etc/passwd\n; rm -rf /\n'), []);
  assert.deepEqual(parseDiskPaths('/dev/sda\n/dev/sda\n'), ['/dev/sda'], 'de-duplicated');
});

test('a partition dump is emitted PER DISK, and never without one', () => {
  // `sfdisk --dump` with no device is a usage error, verified live. A machine whose disks could not
  // be listed must therefore get NO sfdisk entry rather than one guaranteed to fail every run.
  const none = systemLayoutCommands('linux').map((c) => c.file);
  assert.ok(!none.some((f) => f.startsWith('sfdisk-')), none.join(', '));

  const two = systemLayoutCommands('linux', { disks: ['/dev/sda', '/dev/sdb'] });
  const files = two.map((c) => c.file);
  assert.ok(files.includes('sfdisk-sda.txt'));
  assert.ok(files.includes('sfdisk-sdb.txt'));
  const sda = two.find((c) => c.file === 'sfdisk-sda.txt');
  assert.deepEqual(sda?.argv, ['sfdisk', '--dump', '/dev/sda']);
  assert.equal(sda?.needsRoot, true);
});

test('disk discovery excludes loop and optical devices', () => {
  // Six squashfs loops for snaps on the reference box; a partition table from one is meaningless.
  assert.deepEqual([...LINUX_DISK_DISCOVERY], ['lsblk', '-dno', 'PATH', '--nodeps', '-e', '7,11']);
});

test('the Linux set captures the facts a rebuild cannot proceed without', () => {
  const files = systemLayoutCommands('linux', { disks: ['/dev/sda'] }).map((c) => c.file);
  // Each of these answers a question that has no other source: the partition table is not a file,
  // the EFI entries live in motherboard firmware, and a fresh mkfs invalidates every UUID the
  // restored /etc/fstab refers to.
  for (const needed of ['sfdisk-sda.txt', 'blkid.txt', 'efibootmgr.txt', 'lvm-lvs.txt', 'lsblk.txt']) {
    assert.ok(files.includes(needed), `missing ${needed}; have ${files.join(', ')}`);
  }
});

test('platforms with nothing verified to say produce an EMPTY set, not a guessed one', () => {
  // An empty dump is honest. A dump full of commands nobody has ever run on that platform reads as
  // coverage and is not.
  assert.deepEqual(systemLayoutCommands('macos'), []);
  assert.deepEqual(systemLayoutCommands('other'), []);
});

test('privileged commands are marked, so a caller knows which ones need elevation', () => {
  const linux = systemLayoutCommands('linux', { disks: ['/dev/sda'] });
  const byFile = new Map(linux.map((c) => [c.file, c]));
  assert.equal(byFile.get('blkid.txt')?.needsRoot, true);
  assert.equal(byFile.get('sfdisk-sda.txt')?.needsRoot, true);
  // ...and the ones that genuinely do not are not, so we never ask for privileges we do not need.
  assert.equal(byFile.get('lsblk.txt')?.needsRoot, false);
  assert.equal(byFile.get('os-release.txt')?.needsRoot, false);
});

test('a README that is missing facts SAYS so, loudly, rather than reading as complete', () => {
  const commands = systemLayoutCommands('linux', { disks: ['/dev/sda'] });
  const results: SystemLayoutResult[] = commands.map((c) => ({
    file: c.file,
    ok: c.file !== 'efibootmgr.txt',
    ...(c.file === 'efibootmgr.txt'
      ? { error: 'sudo: a password is required', needsRoot: true }
      : {}),
  }));
  const readme = systemLayoutReadme({
    os: 'linux',
    machineName: 'Homeserver (Linux)',
    capturedAt: '2026-09-07T18:00:00.000Z',
    commands,
    results,
  });

  assert.match(readme, /MISSING from this capture/);
  assert.match(readme, /efibootmgr\.txt/);
  assert.match(readme, /needed privileges this backup did not have/);
  // The restore procedure is in the file itself: the one moment anyone reads this, they are on a
  // different machine with no access to this repository.
  assert.match(readme, /sfdisk \/dev\/sdX < sfdisk-sdX\.txt/);
  assert.match(readme, /must be rehearsed before it is trusted/i);
});

test('a complete capture does not invent a missing-facts section', () => {
  const commands = systemLayoutCommands('linux', { disks: ['/dev/sda'] });
  const readme = systemLayoutReadme({
    os: 'linux',
    machineName: 'Homeserver (Linux)',
    capturedAt: '2026-09-07T18:00:00.000Z',
    commands,
    results: commands.map((c) => ({ file: c.file, ok: true })),
  });
  assert.ok(!readme.includes('MISSING from this capture'));
});

test('the dump directory name is stable — a restore looks for it by name', () => {
  assert.equal(SYSTEM_LAYOUT_DIRNAME, 'system-layout');
});
