/**
 * The declared-mount guard: a machine backing up its own tree must not walk the empty mount point
 * of an unplugged disk and commit a restore point that records everything on it as deleted.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  declaredMountsMissing,
  missingDeclaredMounts,
  missingMountsMessage,
  parseFstabMountPoints,
  parseMountInfo,
  parseMountUnitWhere,
  type MountTableSource,
} from './machineBackups.js';

const FSTAB = `# /etc/fstab
/dev/disk/by-id/dm-uuid-LVM-x / ext4 defaults 0 1
/dev/disk/by-uuid/9530 /boot ext4 defaults 0 1
/swap.img\tnone\tswap\tsw\t0\t0
/home/user/tools /home/user/.qa-pins/[esp]\\040tools none bind 0 0
UUID=abcd /mnt/backup ext4 noauto,nofail 0 2
UUID=ef01 /mnt/data/ ext4 defaults,nofail 0 2
/home/user/git/aureum /home/user/.qa-pins/git/[esp] 40aureum none bind 0 0
/mnt/ssd/homeserver-data/git /home/user/elsewhere none bind,nofail 0 0
`;

const MOUNTINFO = [
  '22 1 252:0 / / rw,relatime shared:1 - ext4 /dev/mapper/vg-lv rw',
  '30 22 8:2 / /boot rw,relatime shared:2 - ext4 /dev/sda2 rw',
  '40 22 8:17 / /mnt/ssd rw,noatime shared:3 - ext4 /dev/sdb1 rw',
  '41 22 252:0 /home/user/tools /home/user/.qa-pins/[esp]\\040tools rw shared:1 - ext4 /dev/mapper/vg-lv rw',
].join('\n');

test('fstab: swap, noauto, bind and mistyped lines declare nothing; slashes are normalised', () => {
  assert.deepEqual(parseFstabMountPoints(FSTAB), ['/', '/boot', '/mnt/data']);
});

test('fstab: an octal escape in a real mount point is undone', () => {
  assert.deepEqual(parseFstabMountPoints('UUID=1 /mnt/my\\040disk ext4 defaults 0 2\n'), ['/mnt/my disk']);
});

const INSTALL = '\n[Install]\nWantedBy=dev-disk-by\\x2duuid-1.device\n';

test('mount unit: an installed unit declares its Where=, CRLF and blanks included', () => {
  assert.equal(parseMountUnitWhere(`[Mount]\nWhat=/dev/sdb1\nWhere=/mnt/ssd2\n${INSTALL}`), '/mnt/ssd2');
  assert.equal(parseMountUnitWhere(`[Mount]\r\n  Where = /mnt/usb/  \r\n${INSTALL.replace(/\n/g, '\r\n')}`), '/mnt/usb');
  assert.equal(parseMountUnitWhere('[Mount]\nWhere=/mnt/x\n[Install]\nRequiredBy=local-fs.target\n'), '/mnt/x');
});

test('mount unit: no Where=, not installed, or a snap declares nothing', () => {
  assert.equal(parseMountUnitWhere(`[Mount]\nWhat=/dev/sdb1\n${INSTALL}`), undefined);
  assert.equal(parseMountUnitWhere(`# Where=/mnt/commented\n[Mount]\n${INSTALL}`), undefined);
  assert.equal(parseMountUnitWhere('[Mount]\nWhere=/mnt/old-disk\n'), undefined);
  assert.equal(parseMountUnitWhere('[Mount]\nWhere=/mnt/old\n[Install]\nWantedBy=\n'), undefined);
  assert.equal(parseMountUnitWhere(`[Mount]\nWhere=/snap/core22/2955\n${INSTALL}`), undefined);
});

test('mountinfo: field 5 is the mount point, with octal escapes undone', () => {
  const mounted = parseMountInfo(MOUNTINFO);
  assert.ok(mounted.has('/'));
  assert.ok(mounted.has('/mnt/ssd'));
  assert.ok(mounted.has('/home/user/.qa-pins/[esp] tools'));
  assert.ok(!mounted.has('/mnt/ssd2'));
});

test('a declared mount under a source path that is not mounted is reported', () => {
  const missing = missingDeclaredMounts({
    declared: ['/', '/boot', '/mnt/ssd', '/mnt/ssd2', '/mnt/ssd2'],
    mounted: parseMountInfo(MOUNTINFO),
    sourcePaths: ['/'],
    excludes: [],
  });
  assert.deepEqual(missing, ['/mnt/ssd2']);
});

test('a missing mount outside every source path, or under a literal exclude, is not', () => {
  const mounted = parseMountInfo(MOUNTINFO);
  assert.deepEqual(
    missingDeclaredMounts({ declared: ['/mnt/ssd2'], mounted, sourcePaths: ['/home'], excludes: [] }),
    [],
  );
  assert.deepEqual(
    missingDeclaredMounts({ declared: ['/mnt/ssd2'], mounted, sourcePaths: ['/'], excludes: ['/mnt/ssd2/'] }),
    [],
  );
  assert.deepEqual(
    missingDeclaredMounts({ declared: ['/mnt/nas/x'], mounted, sourcePaths: ['/'], excludes: ['/mnt/nas'] }),
    [],
  );
  // A prefix that is not a parent directory does not exclude.
  assert.deepEqual(
    missingDeclaredMounts({ declared: ['/mnt/ssd2'], mounted, sourcePaths: ['/'], excludes: ['/mnt/ssd'] }),
    ['/mnt/ssd2'],
  );
  // A literal path with brackets excludes, as real paths here contain them.
  assert.deepEqual(
    missingDeclaredMounts({ declared: ['/home/x/[esp] y'], mounted, sourcePaths: ['/'], excludes: ['/home/x/[esp] y'] }),
    [],
  );
  // Glob patterns are not interpreted, so they never silence the guard.
  assert.deepEqual(
    missingDeclaredMounts({ declared: ['/mnt/ssd2'], mounted, sourcePaths: ['/'], excludes: ['/mnt/*'] }),
    ['/mnt/ssd2'],
  );
});

function fakeTable(files: Record<string, string>, dirs: Record<string, string[]> = {}): MountTableSource {
  return {
    readFile: async (path) => {
      const body = files[path];
      if (body === undefined) throw Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
      return body;
    },
    readdir: async (path) => {
      const list = dirs[path];
      if (list === undefined) throw Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
      return list;
    },
  };
}

test('the real-table reader joins fstab and systemd mount units', async () => {
  const source = fakeTable(
    {
      '/proc/self/mountinfo': MOUNTINFO,
      '/etc/fstab': FSTAB,
      '/etc/systemd/system/mnt-ssd.mount': `[Mount]\nWhere=/mnt/ssd\n${INSTALL}`,
      '/etc/systemd/system/mnt-ssd2.mount': `[Mount]\nWhere=/mnt/ssd2\n${INSTALL}`,
      '/etc/systemd/system/mnt-retired.mount': '[Mount]\nWhere=/mnt/retired\n',
    },
    {
      '/etc/systemd/system': ['mnt-ssd.mount', 'mnt-ssd2.mount', 'mnt-retired.mount', 'gone.mount', 'foo.service'],
    },
  );
  const missing = await declaredMountsMissing({ sourcePaths: ['/'], excludes: [] }, source, 'linux');
  assert.deepEqual(missing, ['/mnt/data', '/mnt/ssd2']);
});

test('the reader refuses only on evidence: no mountinfo, or not Linux, means nothing missing', async () => {
  const noMountinfo = fakeTable({ '/etc/fstab': FSTAB });
  assert.deepEqual(await declaredMountsMissing({ sourcePaths: ['/'], excludes: [] }, noMountinfo, 'linux'), []);
  const all = fakeTable({ '/proc/self/mountinfo': '', '/etc/fstab': FSTAB });
  assert.deepEqual(await declaredMountsMissing({ sourcePaths: ['/'], excludes: [] }, all, 'win32'), []);
  assert.deepEqual(await declaredMountsMissing({ sourcePaths: ['/'], excludes: [] }, all, 'darwin'), []);
});

test('the reader works without fstab or systemd', async () => {
  const source = fakeTable({ '/proc/self/mountinfo': MOUNTINFO });
  assert.deepEqual(await declaredMountsMissing({ sourcePaths: ['/'], excludes: [] }, source, 'linux'), []);
});

test('the message names the paths and the way out', () => {
  const one = missingMountsMessage('lowryhomeserver (Linux)', ['/mnt/ssd'], false);
  assert.match(one, /^\/mnt\/ssd is not mounted/);
  assert.match(one, /record everything on it as deleted/);
  assert.match(one, /excludes/);
  const two = missingMountsMessage('box', ['/mnt/a', '/mnt/b'], true);
  assert.match(two, /^\/mnt\/a, \/mnt\/b are not mounted/);
  assert.match(two, /stays paused/);
});
