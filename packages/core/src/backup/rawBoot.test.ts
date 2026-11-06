/**
 * Raw boot capture: the plan and the restore script are pure, so the rules that protect a machine
 * are pinned here without touching a disk.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  GPT_TYPE_BIOS_BOOT,
  GPT_TYPE_ESP,
  RAW_EDGE_BYTES,
  RAW_MAX_PARTITION_BYTES,
  parseBlockInventory,
  planRawCaptures,
  restoreDiskScript,
  type RawManifest,
} from './rawBoot.js';
import { classifyLayoutOutput } from './systemLayout.js';

const VPS = JSON.stringify({
  blockdevices: [
    {
      path: '/dev/sda', name: 'sda', size: 214748364800, type: 'disk', pttype: 'gpt',
      children: [
        { path: '/dev/sda1', name: 'sda1', size: 213663318528, type: 'part', fstype: 'ext4', mountpoint: '/', uuid: '3a7c1f4e-0b1d-4c7a-9a52-0f4f9f6d2c11', label: 'cloudimg-rootfs', parttype: '0fc63daf-8483-4772-8e79-3d69d8477de4' },
        { path: '/dev/sda14', name: 'sda14', size: 4194304, type: 'part', parttype: GPT_TYPE_BIOS_BOOT },
        { path: '/dev/sda15', name: 'sda15', size: 111149056, type: 'part', fstype: 'vfat', mountpoint: '/boot/efi', uuid: '1234-ABCD', label: 'UEFI', parttype: GPT_TYPE_ESP },
        { path: '/dev/sda16', name: 'sda16', size: 957337600, type: 'part', fstype: 'ext4', mountpoint: '/boot', uuid: '9b0c0e4f-6f3c-4a56-8b2b-1c2e2f6a0d10', parttype: 'bc13c2ff-59e6-4262-a352-b275fd6f7172' },
      ],
    },
    { path: '/dev/loop0', name: 'loop0', size: 1000, type: 'loop', pttype: null },
  ],
});

test('inventory keeps real disks and their partitions, drops loops', () => {
  const disks = parseBlockInventory(VPS);
  assert.equal(disks.length, 1);
  assert.equal(disks[0]?.partitions.length, 4);
  assert.equal(disks[0]?.partitions[1]?.number, 14);
});

test('inventory rejects hostile or malformed nodes instead of repairing them', () => {
  const evil = JSON.stringify({ blockdevices: [{ path: '/dev/sda; rm -rf /', name: 'sda', size: 1 << 30, type: 'disk', pttype: 'gpt' }] });
  assert.deepEqual(parseBlockInventory(evil), []);
  assert.deepEqual(parseBlockInventory('not json'), []);
  const evilUuid = JSON.stringify({ blockdevices: [{ path: '/dev/sda', name: 'sda', size: 1 << 30, type: 'disk', pttype: 'gpt', children: [{ path: '/dev/sda1', name: 'sda1', size: 1000, type: 'part', fstype: 'ext4', uuid: '$(reboot)' }] }] });
  assert.equal(parseBlockInventory(evilUuid)[0]?.partitions[0]?.uuid, undefined);
});

test('plan: both disk edges + every boot-critical partition, and NOT the root filesystem', () => {
  const plan = planRawCaptures(parseBlockInventory(VPS));
  const files = plan.jobs.map((j) => j.file).sort();
  assert.deepEqual(files, ['sda-head.bin', 'sda-tail.bin', 'sda14.img', 'sda15.img', 'sda16.img']);
  assert.equal(plan.jobs.find((j) => j.file === 'sda-tail.bin')?.offsetBytes, 214748364800 - RAW_EDGE_BYTES);
});

test('every capture argv is a READ of a device: head/tail/cat, no output path, no dd', () => {
  const plan = planRawCaptures(parseBlockInventory(VPS));
  for (const j of plan.jobs) {
    assert.ok(['head', 'tail', 'cat'].includes(j.argv[0] ?? ''), j.argv.join(' '));
    assert.ok(!j.argv.some((a) => a.startsWith('of=') || a === 'dd' || a === '-o'), j.argv.join(' '));
    assert.ok((j.argv[j.argv.length - 1] ?? '').startsWith('/dev/'));
  }
});

test('an oversized boot partition is skipped AND said so, never read', () => {
  const big = JSON.stringify({ blockdevices: [{ path: '/dev/sda', name: 'sda', size: 1 << 40, type: 'disk', pttype: 'gpt', children: [{ path: '/dev/sda1', name: 'sda1', size: RAW_MAX_PARTITION_BYTES + 1, type: 'part', parttype: GPT_TYPE_ESP }] }] });
  const plan = planRawCaptures(parseBlockInventory(big));
  assert.ok(!plan.jobs.some((j) => j.kind === 'partition'));
  assert.equal(plan.skipped.length, 1);
});

const manifest: RawManifest = {
  schema: 1,
  capturedAt: '2026-10-08T00:00:00.000Z',
  disks: parseBlockInventory(VPS).map((d) => ({ name: d.name, sizeBytes: d.sizeBytes, tableType: d.tableType, partitions: d.partitions })),
  files: planRawCaptures(parseBlockInventory(VPS)).jobs.map((j) => ({ file: j.file, kind: j.kind, disk: j.disk, device: j.device, ...(j.partition !== undefined ? { partition: j.partition } : {}), bytes: j.bytes, sha256: 'a'.repeat(64) })),
  skipped: [],
  failed: [],
};

test('restore script: refuses without exact --yes-erase, checks checksums first, keeps UUIDs', () => {
  const s = restoreDiskScript(manifest);
  assert.match(s, /set -euo pipefail/);
  assert.match(s, /refusing: pass --yes-erase/);
  assert.match(s, /is mounted — refusing/);
  assert.match(s, /sha256sum -c/);
  assert.match(s, /mkfs\.ext4 -F -U '3a7c1f4e-0b1d-4c7a-9a52-0f4f9f6d2c11' -L 'cloudimg-rootfs'/);
  // checksums are verified before the first write to the target
  assert.ok(s.indexOf('sha256sum -c') < s.indexOf('of="$TARGET"'));
  // /boot/efi mounts after /boot would be wrong order only if deeper-first; shallow first:
  assert.ok(s.indexOf('"$MNT"') < s.indexOf('"$MNT/boot/efi"'));
});

test('restore script refuses to embed a value that could become shell syntax', () => {
  const bad: RawManifest = { ...manifest, disks: [{ ...manifest.disks[0]!, partitions: [{ ...manifest.disks[0]!.partitions[0]!, uuid: '1234-ABCD', label: 'x' }] }] };
  assert.doesNotThrow(() => restoreDiskScript(bad));
  const evil: RawManifest = { ...manifest, files: manifest.files.map((f) => ({ ...f, sha256: 'a; reboot' })) };
  assert.throws(() => restoreDiskScript(evil), /unsafe value/);
});

test('layout classification: empty LVM and a BIOS box are honest "nothing here", not failures', () => {
  assert.deepEqual(classifyLayoutOutput({ optional: true }, { code: 0, stdout: '', stderr: '' }).ok, true);
  assert.equal(classifyLayoutOutput({ optional: true }, { code: 1, stdout: '', stderr: 'EFI variables are not supported on this system.' }).ok, true);
  assert.equal(classifyLayoutOutput({}, { code: 0, stdout: '', stderr: '' }).ok, false);
  assert.equal(classifyLayoutOutput({ optional: true }, { code: 1, stdout: '', stderr: 'permission denied' }).ok, false);
});

test('restore script: tail seek is in 512-byte units, so a disk that is not a MiB multiple lands exactly', () => {
  const odd = 256060514304; // real sda size on the reference machine: remainder 352256 mod 1 MiB
  const m: RawManifest = { ...manifest, disks: [{ ...manifest.disks[0]!, sizeBytes: odd }] };
  const s = restoreDiskScript(m);
  assert.match(s, /bs=512 seek=\$\(\( \(SSIZE - 1048576\) \/ 512 \)\)/);
  assert.ok(!/bs=1M seek=/.test(s), 'a 1 MiB-unit seek floors and misplaces the backup GPT');
  assert.equal(odd % 512, 0);
});

test('restore script: a DOS (MBR) disk never gets the tail written or sgdisk -e run on it', () => {
  const dos: RawManifest = { ...manifest, disks: [{ ...manifest.disks[0]!, tableType: 'dos' }], files: manifest.files.filter((f) => f.kind !== 'tail') };
  const s = restoreDiskScript(dos);
  assert.ok(!s.includes('sgdisk'));
  assert.ok(!s.includes('-tail.bin'));
});

test('restore script: every safety check precedes the first write to the target', () => {
  const s = restoreDiskScript(manifest);
  const firstWrite = s.indexOf('of="$TARGET"');
  for (const guard of ['is not a whole disk', 'carries active LVM', 'is held by', 'missing tool', 'sha256sum -c', 'is smaller than the source']) {
    const at = s.indexOf(guard);
    assert.ok(at !== -1 && at < firstWrite, `${guard} must come before the first write`);
  }
});

test('an EFI machine whose efivarfs is unmounted is NOT told it is a BIOS box; empty pvs next to an LVM member is a miss', () => {
  assert.equal(classifyLayoutOutput({ optional: true }, { code: 1, stdout: '', stderr: 'EFI variables are not supported on this system.' }, { efiFirmware: true }).ok, false);
  assert.equal(classifyLayoutOutput({ optional: true, file: 'lvm-pvs.txt' }, { code: 0, stdout: '', stderr: '' }, { hasLvmMember: true }).ok, false);
  assert.equal(classifyLayoutOutput({ optional: true, file: 'lvm-pvs.txt' }, { code: 0, stdout: '', stderr: '' }, { hasLvmMember: false }).ok, true);
});

const withImage: RawManifest = { ...manifest, images: [{ disk: 'sda', partition: 1, path: '/disk-images/sda/sda1.img', bytes: 213663318528 }] };

test('restore script: a partition held as a restic image is dumped in place of a mkfs', () => {
  const s = restoreDiskScript(withImage);
  assert.ok(s.includes(`restic dump "$IMAGE_SNAPSHOT" '/disk-images/sda/sda1.img' | dd of="$PART" bs=4M conv=fsync status=none`));
  const part1 = s.slice(s.indexOf('== partition 1'), s.indexOf('== partition 2'));
  assert.ok(!part1.includes('mkfs'), 'no filesystem is made for an imaged partition');
});

test('restore script with images dies on a missing snapshot id, and checks restic, before the first write', () => {
  const s = restoreDiskScript(withImage);
  const firstWrite = s.indexOf('of="$TARGET"');
  for (const guard of ['die "--image-snapshot <id> is required', 'command -v restic']) {
    const at = s.indexOf(guard);
    assert.ok(at !== -1 && at < firstWrite, `${guard} must come before the first write`);
  }
});

test('restore script without images contains no image-restore code, and an unsafe image path throws', () => {
  const s = restoreDiskScript(manifest);
  for (const needle of ['restic dump', 'IMAGE_SNAPSHOT', 'image-snapshot', 'RESTIC_REPOSITORY', 'command -v restic']) {
    assert.ok(!s.includes(needle), needle);
  }
  assert.throws(() => restoreDiskScript({ ...withImage, images: [{ disk: 'sda', partition: 1, path: '/disk-images/sda1.img; reboot', bytes: 1 }] }), /unsafe value/);
});
