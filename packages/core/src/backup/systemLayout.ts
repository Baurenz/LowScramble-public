/**
 * The few kilobytes restic cannot capture, without which a restored machine does not boot.
 *
 * `restic restore` gives back every file, permission, owner, xattr and ACL — **onto a filesystem
 * that already exists**. It contains none of the things that describe how that filesystem is laid
 * out: the GPT partition table, the LVM physical/volume/logical-volume structure, the filesystem
 * UUIDs `/etc/fstab` refers to, or the EFI NVRAM boot entry. Restoring `/boot/efi/**` as *files*
 * into a partition you made by hand does not make a machine boot.
 *
 * Measured on the reference Linux install 2026-09-07, this is exactly the gap:
 *
 * ```
 * sda 238.5G   sda1 1G vfat /boot/efi   sda2 2G ext4 /boot   sda3 235.4G LVM2_member
 *                                                            └ vg/lv 235.4G ext4 /
 * UEFI boot, single VG, ZERO free extents
 * ```
 *
 * Every one of those facts is needed to rebuild the machine and not one of them is a file. So this
 * module writes them *into* a directory that the backup then picks up as ordinary files — a few
 * kilobytes that turn "I have all my data" into "I can rebuild this machine".
 *
 * ## Three rules this follows
 *
 * 1. **Never fail the backup.** A layout command that is missing, refused or slow is recorded as a
 *    failure *in the dump* and the run continues. A machine that captured its data but not its
 *    partition table is vastly better than one that captured neither.
 * 2. **Read-only, every command.** Nothing here modifies a disk, and the argv is built here rather
 *    than accepted from a caller so that stays true. `sfdisk` is invoked with `--dump`, never with
 *    a layout to apply; `sgdisk` with `--backup`, never `--load-backup`.
 * 3. **Elevation is optional and its absence is visible.** Most of these need root to read a raw
 *    device. Where a command is marked {@link SystemLayoutCommand.needsRoot} the caller may prefix
 *    it (`sudo -n`), and when that is unavailable the dump records precisely which facts are
 *    missing rather than silently producing a half-useful file.
 */

import type { MachineOs } from './types.js';

/** Directory (under the daemon's config root) the dump is written into, and which the backup reads. */
export const SYSTEM_LAYOUT_DIRNAME = 'system-layout';

/** Longest any single layout command may take. They are all metadata reads; none should be slow. */
export const SYSTEM_LAYOUT_TIMEOUT_MS = 20_000;

/** Bytes kept from one command's output. A partition dump is small; this only bounds a pathological one. */
export const SYSTEM_LAYOUT_MAX_BYTES = 512 * 1024;

export interface SystemLayoutCommand {
  /** File the output is written to, inside {@link SYSTEM_LAYOUT_DIRNAME}. */
  file: string;
  argv: readonly string[];
  /** Needs to read a raw block device or privileged metadata. */
  needsRoot: boolean;
  /** One line saying what this fact is for, written into the dump's own README. */
  why: string;
  /**
   * An empty answer (or "not supported here") is a true answer rather than a failure: a machine
   * without LVM prints nothing from `pvs`, and a BIOS-booted one has no EFI variables to list.
   */
  optional?: boolean;
}

/**
 * How the physical disks are discovered before a partition dump can name one.
 *
 * `-e 7,11` drops loop (7) and sr/optical (11) devices — this box carries six squashfs loops for
 * snaps, and dumping a partition table from one is meaningless. `--nodeps` keeps it to whole disks
 * rather than their partitions.
 */
export const LINUX_DISK_DISCOVERY: readonly string[] = [
  'lsblk',
  '-dno',
  'PATH',
  '--nodeps',
  '-e',
  '7,11',
];

/**
 * Turn `lsblk`'s output into device paths safe to put on a command line.
 *
 * The output is trusted (it is our own command), but this is still the boundary where a string
 * becomes an argv entry, so it is shape-checked: `/dev/` followed by ordinary device-name
 * characters and nothing else. Anything unexpected is dropped rather than passed to `sfdisk`.
 */
export function parseDiskPaths(stdout: string): string[] {
  const out: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const path = line.trim();
    if (/^\/dev\/[A-Za-z0-9_.\-/]{1,64}$/.test(path) && !out.includes(path)) out.push(path);
  }
  return out;
}


/**
 * What to capture on a Linux machine.
 *
 * Ordered roughly by how early a restore needs it: you cannot make a filesystem before you have a
 * partition table, and you cannot mount by UUID before you know the UUIDs.
 */
function linuxCommands(disks: readonly string[]): SystemLayoutCommand[] {
  return [
    // One per physical disk, because `sfdisk --dump` with no device is a usage error — verified live
    // 2026-09-07: it answers `sfdisk: no disk device specified` and writes nothing. Emitted only for
    // disks that were actually discovered, so a machine whose disks could not be listed gets NO
    // sfdisk entry rather than one that always fails.
    ...disks.map((disk) => ({
      file: `sfdisk-${disk.replace(/^.*\//, '')}.txt`,
      argv: ['sfdisk', '--dump', disk] as readonly string[],
      needsRoot: true,
      why: `The partition table of ${disk} as text. Restorable with \`sfdisk ${disk} < this\`, and human-readable unlike a binary GPT backup.`,
    })),
    {
      file: 'lsblk.txt',
      argv: ['lsblk', '-o', 'NAME,SIZE,TYPE,FSTYPE,UUID,PARTUUID,MOUNTPOINT'],
      needsRoot: false,
      why: 'The whole block-device tree — the map everything else is read against.',
    },
    {
      file: 'blkid.txt',
      argv: ['blkid'],
      needsRoot: true,
      why: 'Filesystem UUIDs. /etc/fstab mounts by UUID, so a rebuilt filesystem with a new UUID will not boot until fstab is corrected against this.',
    },
    {
      file: 'lvm-pvs.txt',
      optional: true,
      argv: ['pvs', '-o', '+pv_used,pv_free'],
      needsRoot: true,
      why: 'LVM physical volumes.',
    },
    {
      file: 'lvm-vgs.txt',
      optional: true,
      argv: ['vgs', '-o', '+vg_free_count,vg_extent_size'],
      needsRoot: true,
      why: 'LVM volume groups, including free extents — the figure that decides whether a snapshot-based restore is even possible.',
    },
    {
      file: 'lvm-lvs.txt',
      optional: true,
      argv: ['lvs', '-o', '+lv_path,lv_size'],
      needsRoot: true,
      why: 'LVM logical volumes and their sizes. Recreating these in the wrong order or size is the usual way a hand-built restore fails.',
    },
    {
      file: 'efibootmgr.txt',
      optional: true,
      argv: ['efibootmgr', '-v'],
      needsRoot: true,
      why: 'The EFI NVRAM boot entries. These live in motherboard firmware, NOT on the disk, so no disk image contains them — they must be recreated by hand from this.',
    },
    {
      file: 'mounts.txt',
      argv: ['findmnt', '--real', '-o', 'TARGET,SOURCE,FSTYPE,OPTIONS'],
      needsRoot: false,
      why: 'What was actually mounted where at backup time, to compare against a restored /etc/fstab.',
    },
    {
      file: 'os-release.txt',
      argv: ['cat', '/etc/os-release'],
      needsRoot: false,
      why: 'Which distribution and release to install before restoring onto it.',
    },
    {
      file: 'kernel.txt',
      argv: ['uname', '-a'],
      needsRoot: false,
      why: 'Kernel and architecture, so the rescue media matches.',
    },
  ];
}

/**
 * What to capture on Windows.
 *
 * Deliberately thinner than the Linux set, and honestly so: this project does not promise a
 * bootable Windows restore from Scramble (see the vault's `Machine-Restore-and-Recovery`), so these
 * facts exist to make a *manual* rebuild accurate — the disk sizes and layout you must recreate
 * before restoring files onto it — not to drive an automated one.
 */
function windowsCommands(): SystemLayoutCommand[] {
  const ps = (script: string): readonly string[] => [
    'powershell',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ];
  return [
    {
      file: 'disks.txt',
      argv: ps('Get-Disk | Format-List Number,FriendlyName,SerialNumber,Size,PartitionStyle,BusType'),
      needsRoot: false,
      why: 'Physical disks, their size and partition style (GPT vs MBR).',
    },
    {
      file: 'partitions.txt',
      argv: ps('Get-Partition | Format-List DiskNumber,PartitionNumber,DriveLetter,Size,Type,GptType,IsBoot,IsSystem'),
      needsRoot: false,
      why: 'Partition layout including which one is the boot/system partition.',
    },
    {
      file: 'volumes.txt',
      argv: ps('Get-Volume | Format-List DriveLetter,FileSystemLabel,FileSystem,Size,SizeRemaining,UniqueId'),
      needsRoot: false,
      why: 'Volumes, filesystems and their identifiers.',
    },
    {
      file: 'bitlocker.txt',
      argv: ps('Get-BitLockerVolume | Format-List MountPoint,VolumeStatus,ProtectionStatus,EncryptionMethod'),
      needsRoot: true,
      why: 'Whether a volume is encrypted. A BitLocker volume whose recovery key is not saved elsewhere cannot be read after a motherboard change, however complete the backup is.',
    },
  ];
}

/**
 * The layout facts worth capturing for this OS, or an empty list where we have nothing verified to
 * say — an empty dump is honest; a dump full of commands nobody has run is not.
 */
export function systemLayoutCommands(
  os: MachineOs,
  options: { disks?: readonly string[] } = {},
): SystemLayoutCommand[] {
  switch (os) {
    case 'linux':
      return linuxCommands(options.disks ?? []);
    case 'windows':
      return windowsCommands();
    case 'macos':
    case 'other':
      return [];
  }
}

/** One command's result, as recorded in the dump. */
export interface SystemLayoutResult {
  file: string;
  ok: boolean;
  /** Present when the command failed — why, in one line. */
  error?: string;
  /** True when this failed *because* it needed privileges we did not have. */
  needsRoot?: boolean;
  /** Present on an `ok` result that is an honest "nothing here" — said in the README, not hidden. */
  note?: string;
}

/**
 * Decide whether one layout command's outcome is a captured fact, a true "nothing here", or a miss.
 *
 * Before this existed an empty `pvs` on a machine with no LVM was reported as `FAILED — exit 0` and
 * "needed privileges this backup did not have" — a false alarm that taught the reader to ignore the
 * ⚠ section, which is the one place a real gap is supposed to stand out.
 */
export function classifyLayoutOutput(
  command: Pick<SystemLayoutCommand, 'optional'> & { file?: string },
  r: { code: number | null; stdout: string; stderr: string },
  hints: { hasLvmMember?: boolean; efiFirmware?: boolean } = {},
): { ok: boolean; note?: string } {
  if (r.code === 0 && r.stdout.trim().length > 0) return { ok: true };
  if (command.optional === true) {
    // An empty LVM listing is only believable when the disks show no LVM member at all.
    if (r.code === 0) {
      if (hints.hasLvmMember === true && /^lvm-/.test(command.file ?? '')) return { ok: false };
      return { ok: true, note: 'nothing to report on this machine (e.g. no LVM)' };
    }
    // "EFI variables not supported" also appears on an EFI machine whose efivarfs is not mounted;
    // only a machine that did not boot via EFI firmware may call it BIOS.
    if (/EFI variables are not supported/i.test(r.stderr) && hints.efiFirmware !== true) {
      return { ok: true, note: 'not an EFI-booted machine — BIOS boot, so no NVRAM entries exist to restore' };
    }
  }
  return { ok: false };
}

/**
 * The README written beside the dump.
 *
 * Written every time rather than once, because the one moment a person reads this file is during a
 * restore — on a different machine, months later, under stress, with no access to this repository
 * or its documentation. It has to be self-contained.
 */
export function systemLayoutReadme(input: {
  os: MachineOs;
  machineName: string;
  capturedAt: string;
  commands: readonly SystemLayoutCommand[];
  results: readonly SystemLayoutResult[];
}): string {
  const byFile = new Map(input.results.map((r) => [r.file, r]));
  const missing = input.results.filter((r) => !r.ok);
  const lines: string[] = [
    `# System layout for ${input.machineName}`,
    '',
    `Captured ${input.capturedAt} by LowScramble, immediately before a machine backup.`,
    '',
    '## Why this directory exists',
    '',
    'A restic backup restores files onto a filesystem that already exists. It contains **none** of',
    'the facts describing how that filesystem is laid out — the partition table, the LVM structure,',
    'the filesystem UUIDs `/etc/fstab` refers to, or the EFI boot entries (which live in motherboard',
    'firmware, not on the disk at all). Without them a complete restore still does not boot.',
    '',
    'These files are those facts. They are a few kilobytes and they are the difference between',
    '"I have all my data" and "I can rebuild this machine".',
    '',
    '## Rough order of a bare-metal restore',
    '',
    '1. Boot rescue media matching `kernel.txt` / `os-release.txt`.',
    '2. Recreate the partition table of each disk: `sfdisk /dev/sdX < sfdisk-sdX.txt`.',
    '3. Recreate LVM per `lvm-pvs.txt` / `lvm-vgs.txt` / `lvm-lvs.txt` (`pvcreate`, `vgcreate`, `lvcreate`).',
    '4. `mkfs` each filesystem, then restore with restic into the mounted tree.',
    '5. Fix `/etc/fstab` against the NEW UUIDs — the restored fstab refers to the old ones in `blkid.txt`.',
    '6. `chroot` in, then `grub-install` + `update-grub`, and recreate the EFI entries from `efibootmgr.txt`.',
    '',
    'If a `raw/` directory and `restore-disk.sh` sit beside these files, steps 2 and 4 are automated:',
    '`raw/` holds the byte-exact first/last MiB of each disk and every boot partition, and the script',
    'rebuilds the disk with the ORIGINAL partition and filesystem UUIDs, then tells you the one',
    '`restic restore` command that brings the files back. Read `raw/MANIFEST.json` first — it lists',
    'anything that could not be captured raw. ⚠ `raw/` holds byte-exact boot partitions: an initramfs',
    'can embed LUKS keyfiles. It is only ever stored in the encrypted restic repository, mode 0700.',
    '',
    '**A restore must be rehearsed before it is trusted — use a spare disk or a loop device.**',
    '',
    '## What each file is',
    '',
  ];
  for (const command of input.commands) {
    const result = byFile.get(command.file);
    const state =
      result === undefined
        ? '(not run)'
        : result.ok
          ? result.note !== undefined
            ? `ok — ${result.note}`
            : 'ok'
          : `FAILED — ${result.error ?? 'unknown'}`;
    lines.push(`- **${command.file}** — ${command.why}`);
    lines.push(`  \`${command.argv.join(' ')}\` → ${state}`);
  }
  if (missing.length > 0) {
    lines.push('', '## ⚠ Facts that are MISSING from this capture', '');
    for (const m of missing) {
      lines.push(
        `- \`${m.file}\`${m.needsRoot === true ? ' — needed privileges this backup did not have' : ''}: ${m.error ?? 'failed'}`,
      );
    }
    lines.push(
      '',
      'A restore will have to reconstruct these by hand, or guess. If they need root, running the',
      'backup with permission to read privileged metadata would capture them next time.',
    );
  }
  return `${lines.join('\n')}\n`;
}
