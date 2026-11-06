/**
 * The raw bytes a file-level restore point cannot hold, so that "restore the machine" can mean
 * "give me back the disk" and not just "give me back the files".
 *
 * `restic` captures every file. It cannot capture what is *between and around* the files: the
 * protective MBR and its boot code, both copies of the GPT (which carry the disk GUID and every
 * partition GUID), the BIOS-boot partition GRUB's core image lives in, and the exact bytes of the
 * FAT/ext4 volumes the firmware reads before any operating system exists. Without those, a restored
 * tree sits on a disk the machine does not recognise as its own.
 *
 * This module is the PLAN for capturing them — pure, so the rules are testable without a disk —
 * plus the generator for the script that applies them back. Nothing here touches a device.
 *
 * ## What is captured, and what honestly is not
 *
 * - **Captured, byte for byte:** the first and last MiB of every disk (protective MBR, boot code,
 *   primary + backup GPT, the post-MBR gap), and every boot-critical partition up to a size cap
 *   (BIOS-boot, EFI System, `/boot`).
 * - **Captured as files, not blocks:** everything else — `/`, `/home`, … — via the restic snapshot
 *   that carries this directory. Restored onto a freshly made filesystem **with the original UUID
 *   and label**, so `/etc/fstab`, GRUB and initramfs all still find their volumes.
 * - **Live copies:** a boot partition is read while mounted, so it is crash-consistent (as after a
 *   power cut), not frozen. Filesystems are re-made with their UUID/label but default mkfs options.
 * - **NOT preserved:** the physical placement of blocks inside a data filesystem and the stale
 *   bytes in its free space. A live, mounted ext4 cannot be imaged consistently without freezing
 *   it, which on a remote server means freezing SSH; and sending its free space would spend the
 *   70 GB/day allowance on deleted data. No file, permission, owner, xattr or boot structure is
 *   lost by this — only the layout of blocks no program can observe.
 *
 * ## Rules this follows
 *
 * 1. **Read-only, every command.** The argv is `head -c`, `tail -c`, `cat` on a device — none takes
 *    an output path or modifies anything. The only writing script is {@link restoreDiskScript}, which
 *    is a *file we generate*, never something we run.
 * 2. **Never fail the backup.** A capture that cannot run is recorded as missing in the manifest.
 * 3. **Bounded.** A per-partition cap and a total cap, so a mis-detected 2 TB "ESP" cannot fill
 *    the config disk.
 */

import { createHash } from 'node:crypto';

/** Subdirectory of the system-layout dump holding the raw captures. */
export const RAW_DIRNAME = 'raw';
export const RAW_MANIFEST_FILE = 'MANIFEST.json';
export const RESTORE_SCRIPT_FILE = 'restore-disk.sh';

/** First and last this-many bytes of every disk: MBR + boot code + GPT headers + the gap. */
export const RAW_EDGE_BYTES = 1024 * 1024;
/** A boot-critical partition larger than this is recorded as skipped, not read. */
export const RAW_MAX_PARTITION_BYTES = 2 * 1024 ** 3;
/** All raw captures of one run together. */
export const RAW_MAX_TOTAL_BYTES = 6 * 1024 ** 3;
/** All raw captures of one run together — the step may never hold the backup up longer than this. */
export const RAW_OVERALL_DEADLINE_MS = 25 * 60 * 1000;
/** One capture's wall-clock bound. A 2 GiB read from a slow VPS disk is minutes, not hours. */
export const RAW_CAPTURE_TIMEOUT_MS = 15 * 60 * 1000;

export const GPT_TYPE_BIOS_BOOT = '21686148-6449-6e6f-744e-656564454649'.toLowerCase();
export const GPT_TYPE_ESP = 'c12a7328-f81f-11d2-ba4b-00a0c93ec93b';
export const GPT_TYPE_XBOOTLDR = 'bc13c2ff-59e6-4262-a352-b275fd6f7172';
const BOOT_CRITICAL_GPT_TYPES = new Set([GPT_TYPE_BIOS_BOOT, GPT_TYPE_ESP, GPT_TYPE_XBOOTLDR]);

/** `lsblk` as JSON, bytes not human sizes, loop and optical devices dropped. */
export const LINUX_BLOCK_INVENTORY: readonly string[] = [
  'lsblk',
  '-J',
  '-b',
  '-e',
  '7,11',
  '-o',
  'PATH,NAME,SIZE,TYPE,PTTYPE,PARTTYPE,FSTYPE,MOUNTPOINT,PKNAME,UUID,LABEL',
];

export interface RawPartition {
  /** `/dev/sda15` */
  path: string;
  /** `sda15` */
  name: string;
  /** 1-based partition number on its disk. */
  number: number;
  sizeBytes: number;
  /** GPT type GUID, lower-case, when the table is GPT. */
  typeGuid?: string;
  fstype?: string;
  mountpoint?: string;
  uuid?: string;
  label?: string;
}

export interface RawDisk {
  path: string;
  name: string;
  sizeBytes: number;
  /** `gpt` or `dos`. Anything else (no table, `loop`, …) is not captured. */
  tableType: 'gpt' | 'dos';
  partitions: RawPartition[];
}

const DEVICE_PATH = /^\/dev\/[A-Za-z0-9_.\-]{1,64}$/;
const DEVICE_NAME = /^[A-Za-z0-9_.\-]{1,64}$/;
const UUID_SHAPE = /^[0-9A-Fa-f][0-9A-Fa-f-]{3,63}$/;
const LABEL_SHAPE = /^[A-Za-z0-9_.\- ]{1,64}$/;

interface LsblkNode {
  path?: unknown;
  name?: unknown;
  size?: unknown;
  type?: unknown;
  pttype?: unknown;
  parttype?: unknown;
  fstype?: unknown;
  mountpoint?: unknown;
  pkname?: unknown;
  uuid?: unknown;
  label?: unknown;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function sizeOf(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * `lsblk -J` output → the disks worth capturing and their partitions.
 *
 * Shape-checked at every field because this is where text from a command becomes an argv entry.
 * A node that fails any check is DROPPED, never repaired: a partition we mis-describe is one we
 * would read from the wrong place.
 */
export function parseBlockInventory(stdout: string): RawDisk[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const roots = (parsed as { blockdevices?: unknown }).blockdevices;
  if (!Array.isArray(roots)) return [];
  const nodes = roots as LsblkNode[];
  const disks: RawDisk[] = [];
  for (const d of nodes) {
    if (d.type !== 'disk') continue;
    const path = str(d.path);
    const name = str(d.name);
    const size = sizeOf(d.size);
    const table = str(d.pttype);
    if (path === undefined || name === undefined || size === undefined) continue;
    if (!DEVICE_PATH.test(path) || !DEVICE_NAME.test(name)) continue;
    if (table !== 'gpt' && table !== 'dos') continue;
    const partitions: RawPartition[] = [];
    // lsblk nests partitions as `children`; flatten one level (a partition's own children — LVM,
    // crypt — are deliberately not captured here).
    const kids = (d as { children?: unknown }).children;
    for (const p of Array.isArray(kids) ? (kids as LsblkNode[]) : []) {
      if (p.type !== 'part') continue;
      const ppath = str(p.path);
      const pname = str(p.name);
      const psize = sizeOf(p.size);
      if (ppath === undefined || pname === undefined || psize === undefined) continue;
      if (!DEVICE_PATH.test(ppath) || !DEVICE_NAME.test(pname)) continue;
      const m = /(\d+)$/.exec(pname);
      if (m === null) continue;
      const uuid = str(p.uuid);
      const label = str(p.label);
      const typeGuid = str(p.parttype)?.toLowerCase();
      const fstype = str(p.fstype);
      const mountpoint = str(p.mountpoint);
      partitions.push({
        path: ppath,
        name: pname,
        number: Number(m[1]),
        sizeBytes: psize,
        ...(typeGuid !== undefined && /^[0-9a-f-]{36}$/.test(typeGuid) ? { typeGuid } : {}),
        ...(fstype !== undefined && /^[A-Za-z0-9_]{1,32}$/.test(fstype) ? { fstype } : {}),
        ...(mountpoint !== undefined && /^\/[A-Za-z0-9_.\-/]{0,200}$/.test(mountpoint) && !mountpoint.split('/').includes('..') ? { mountpoint } : {}),
        ...(uuid !== undefined && UUID_SHAPE.test(uuid) ? { uuid } : {}),
        ...(label !== undefined && LABEL_SHAPE.test(label) ? { label } : {}),
      });
    }
    disks.push({ path, name, sizeBytes: size, tableType: table, partitions });
  }
  return disks;
}

export type RawJobKind = 'head' | 'tail' | 'partition';

export interface RawJob {
  /** File name inside {@link RAW_DIRNAME}. */
  file: string;
  kind: RawJobKind;
  device: string;
  /** Disk this belongs to (`sda`). */
  disk: string;
  /** Partition number, for `partition` jobs. */
  partition?: number;
  /** Exactly how many bytes the read must produce — a short read is a failure, not a smaller file. */
  bytes: number;
  /** Byte offset on the DISK this capture starts at (0 for head, size − edge for tail, partition start unknown → omitted). */
  offsetBytes?: number;
  /** Needs root; the caller prefixes `sudo -n`. */
  argv: readonly string[];
}

export interface RawSkip {
  what: string;
  reason: string;
}

export interface RawPlan {
  jobs: RawJob[];
  skipped: RawSkip[];
}

/** Is this partition one the firmware or bootloader reads before an OS exists? */
export function isBootCritical(p: RawPartition, tableType: 'gpt' | 'dos'): boolean {
  if (p.typeGuid !== undefined && BOOT_CRITICAL_GPT_TYPES.has(p.typeGuid)) return true;
  if (p.mountpoint === '/boot' || p.mountpoint === '/boot/efi') return true;
  // A DOS table has no type GUIDs; its boot partition is recognised by where it is mounted, above.
  void tableType;
  return false;
}

/**
 * What to read from each disk. Order is the order a restore needs them: table first.
 *
 * `tail -c` seeks on a block device, so no `dd` (and no `of=`) is needed anywhere — which is what
 * keeps the read-only rule checkable by looking at the argv.
 */
export function planRawCaptures(disks: readonly RawDisk[]): RawPlan {
  const jobs: RawJob[] = [];
  const skipped: RawSkip[] = [];
  let total = 0;
  const budget = (n: number): boolean => {
    if (total + n > RAW_MAX_TOTAL_BYTES) return false;
    total += n;
    return true;
  };

  for (const disk of disks) {
    if (disk.sizeBytes < RAW_EDGE_BYTES * 4) {
      skipped.push({ what: disk.path, reason: 'disk too small to have separate head and tail regions' });
      continue;
    }
    if (budget(disk.tableType === 'gpt' ? RAW_EDGE_BYTES * 2 : RAW_EDGE_BYTES)) {
      jobs.push({
        file: `${disk.name}-head.bin`,
        kind: 'head',
        device: disk.path,
        disk: disk.name,
        bytes: RAW_EDGE_BYTES,
        offsetBytes: 0,
        argv: ['head', '-c', String(RAW_EDGE_BYTES), disk.path],
      });
      // A DOS table keeps no backup copy at the end of the disk; its tail is just partition data.
      if (disk.tableType === 'gpt') jobs.push({
        file: `${disk.name}-tail.bin`,
        kind: 'tail',
        device: disk.path,
        disk: disk.name,
        bytes: RAW_EDGE_BYTES,
        offsetBytes: disk.sizeBytes - RAW_EDGE_BYTES,
        argv: ['tail', '-c', String(RAW_EDGE_BYTES), disk.path],
      });
    } else {
      skipped.push({ what: `${disk.path} edges`, reason: 'total raw-capture budget exhausted' });
    }
    for (const p of disk.partitions) {
      if (!isBootCritical(p, disk.tableType)) continue;
      if (p.sizeBytes > RAW_MAX_PARTITION_BYTES) {
        skipped.push({ what: p.path, reason: `boot partition is ${String(p.sizeBytes)} bytes, over the ${String(RAW_MAX_PARTITION_BYTES)} cap` });
        continue;
      }
      if (!budget(p.sizeBytes)) {
        skipped.push({ what: p.path, reason: 'total raw-capture budget exhausted' });
        continue;
      }
      jobs.push({
        file: `${p.name}.img`,
        kind: 'partition',
        device: p.path,
        disk: disk.name,
        partition: p.number,
        bytes: p.sizeBytes,
        argv: ['cat', p.path],
      });
    }
  }
  return { jobs, skipped };
}

/** One finished capture, as recorded in the manifest. */
export interface RawManifestEntry {
  file: string;
  kind: RawJobKind;
  disk: string;
  device: string;
  partition?: number;
  bytes: number;
  sha256: string;
  offsetBytes?: number;
}

export interface RawManifest {
  schema: 1;
  capturedAt: string;
  disks: Array<{
    name: string;
    sizeBytes: number;
    tableType: 'gpt' | 'dos';
    partitions: RawPartition[];
  }>;
  files: RawManifestEntry[];
  /** What was NOT captured raw, and why — a restore must read this before trusting the rest. */
  skipped: RawSkip[];
  /** Jobs that failed (short read, permission, timeout). */
  failed: Array<{ file: string; error: string }>;
  /** Partitions whose filesystem lives in the restic snapshot as an image, read back with `restic dump`. */
  images?: Array<{ disk: string; partition: number; path: string; bytes: number }>;
}

/** Streaming digest, so a 2 GiB partition is hashed as it is written and never held in memory. */
export function newSha256(): ReturnType<typeof createHash> {
  return createHash('sha256');
}

// ── the restore script ───────────────────────────────────────────────────────────────────────────

const SHELL_SAFE = /^[A-Za-z0-9_.\-/ :=+@,]*$/;

function sh(value: string): string {
  // Everything interpolated into the script has already passed a strict shape check; this is the
  // second, independent line: refuse (throw) rather than escape, so a surprising value can never
  // become shell syntax in a script that runs as root.
  if (!SHELL_SAFE.test(value)) throw new Error(`refusing to embed an unsafe value in the restore script: ${JSON.stringify(value)}`);
  return `'${value}'`;
}

/**
 * The script that rebuilds a disk from this directory.
 *
 * It lives in the dump, beside the data it consumes, because the one moment anyone reads it is
 * during a restore, on a machine that has nothing else of ours.
 *
 * **Destructive by nature, so it is built to be hard to run by accident:** it needs root, it
 * refuses a target that is mounted or smaller than the source, and it only proceeds when
 * `--yes-erase <exact target path>` is given. It verifies every raw file against the manifest's
 * SHA-256 before writing a single byte to the target.
 *
 * LVM and LUKS volumes are NOT rebuilt (recreating them is a decision, not a copy); the script
 * says so and stops before the file restore rather than guessing.
 */
export function restoreDiskScript(manifest: RawManifest): string {
  const images = manifest.images ?? [];
  for (const img of images) sh(img.path);
  const imaged = images.length > 0;
  const L: string[] = [
    '#!/usr/bin/env bash',
    '# Generated by LowScramble — rebuilds a disk from the raw boot structures in this directory.',
    `# Captured ${manifest.capturedAt}. READ THE WHOLE SCRIPT BEFORE RUNNING IT: it ERASES the target.`,
    '#',
    '#   restore-disk.sh <source-disk> <target-device> --yes-erase <target-device> [--mount-at /mnt/restore]',
    ...(imaged
      ? [
          '#   --image-snapshot <id> is required: this capture has partition images in restic.',
          '#   RESTIC_REPOSITORY and RESTIC_PASSWORD_FILE must be exported by the caller; restic reads them.',
        ]
      : []),
    '#',
    '# After it finishes the partitions exist with their ORIGINAL GUIDs and filesystem UUIDs and are',
    '# mounted under the mount point; it then prints the one `restic restore` command to run.',
    'set -euo pipefail',
    'HERE="$(cd "$(dirname "$0")" && pwd)"',
    'die() { echo "restore-disk: $*" >&2; exit 1; }',
    '[ "$(id -u)" = 0 ] || die "run as root"',
    '[ "$#" -ge 4 ] || die "usage: restore-disk.sh <source-disk> <target-device> --yes-erase <target-device> [--mount-at DIR]"',
    'SRC="$1"; TARGET="$2"; shift 2',
    'CONFIRM=""; MNT=/mnt/restore',
    ...(imaged ? ['IMAGE_SNAPSHOT=""'] : []),
    'while [ "$#" -gt 0 ]; do case "$1" in',
    '  --yes-erase) CONFIRM="${2:-}"; shift 2;;',
    '  --mount-at) MNT="${2:-}"; shift 2;;',
    ...(imaged ? ['  --image-snapshot) IMAGE_SNAPSHOT="${2:-}"; shift 2;;'] : []),
    '  *) die "unknown argument: $1";; esac; done',
    '[ "$CONFIRM" = "$TARGET" ] || die "refusing: pass --yes-erase $TARGET to confirm you mean to ERASE it"',
    ...(imaged
      ? [
          '[ -n "$IMAGE_SNAPSHOT" ] || die "--image-snapshot <id> is required: this capture has partition images in restic"',
          'case "$IMAGE_SNAPSHOT" in *[!0-9a-f]*) die "--image-snapshot must be 8 to 64 lowercase hex characters";; esac',
          '[ "${#IMAGE_SNAPSHOT}" -ge 8 ] && [ "${#IMAGE_SNAPSHOT}" -le 64 ] || die "--image-snapshot must be 8 to 64 lowercase hex characters"',
        ]
      : []),
    'TARGET="$(readlink -f -- "$TARGET")"',
    '[ -b "$TARGET" ] || die "$TARGET is not a block device"',
    'case "$(lsblk -dno TYPE "$TARGET")" in disk|loop) ;; *) die "$TARGET is not a whole disk (a partition or mapper device was given)";; esac',
    'if lsblk -nro MOUNTPOINT "$TARGET" | grep -q .; then die "$TARGET (or a partition on it) is mounted — refusing"; fi',
    'if [ "$(lsblk -nro TYPE "$TARGET" | tail -n +2 | grep -vcx part)" != 0 ]; then die "$TARGET carries active LVM/LUKS/RAID volumes — deactivate them first"; fi',
    'for h in "/sys/block/$(basename "$TARGET")/holders"/* "/sys/block/$(basename "$TARGET")"/*/holders/*; do [ -e "$h" ] && die "$TARGET is held by $(basename "$h") — release it first"; done',
    'for t in sha256sum dd partprobe udevadm blockdev lsblk mount; do command -v "$t" >/dev/null || die "missing tool: $t"; done',
    ...(imaged ? ['command -v restic >/dev/null || die "missing tool: restic (install it before running this)"'] : []),
    'echo "About to ERASE:"; lsblk -o NAME,SIZE,MODEL,SERIAL,FSTYPE,LABEL "$TARGET"; sleep 5',
    'TSIZE="$(blockdev --getsize64 "$TARGET")"',
    'case "$SRC" in',
  ];
  for (const disk of manifest.disks) {
    if (!DEVICE_NAME.test(disk.name)) continue;
    const files = manifest.files.filter((f) => f.disk === disk.name);
    const imageOf = (n: number) => images.find((i) => i.disk === disk.name && i.partition === n);
    L.push(`  ${sh(disk.name)})`);
    L.push(`    SSIZE=${String(disk.sizeBytes)}`);
    L.push('    [ "$TSIZE" -ge "$SSIZE" ] || die "target is smaller than the source disk ($TSIZE < $SSIZE bytes)"');
    const needs = new Set<string>();
    for (const part of disk.partitions) {
      const raw = files.some((f) => f.kind === 'partition' && f.partition === part.number);
      if (raw || imageOf(part.number) !== undefined) continue;
      if (part.fstype === 'ext4' || part.fstype === 'ext3' || part.fstype === 'ext2') needs.add(`mkfs.${part.fstype}`);
      else if (part.fstype === 'xfs') needs.add('mkfs.xfs');
      else if (part.fstype === 'btrfs') needs.add('mkfs.btrfs');
      else if (part.fstype === 'swap') needs.add('mkswap');
    }
    if (disk.tableType === 'gpt' && !manifest.disks.every((d) => d.sizeBytes === disk.sizeBytes)) needs.add('sgdisk');
    for (const t of needs) L.push(`    command -v ${t} >/dev/null || die "missing tool: ${t} (install it before running this)"`);
    L.push('    echo "== verifying captured files against their checksums"');
    for (const f of files) {
      L.push(`    echo ${sh(`${f.sha256}  ${RAW_DIRNAME}/${f.file}`)} | ( cd "$HERE" && sha256sum -c - ) || die "checksum mismatch: ${f.file}"`);
    }
    const head = files.find((f) => f.kind === 'head');
    const tail = files.find((f) => f.kind === 'tail');
    L.push('    echo "== partition table + boot code"');
    if (head === undefined) {
      L.push('    die "this capture has no head region for this disk — rebuild the table by hand from ../sfdisk-*.txt"');
    } else {
      L.push(`    dd if="$HERE/${RAW_DIRNAME}/${head.file}" of="$TARGET" bs=1M conv=notrunc,fsync status=none`);
      if (disk.tableType === 'gpt') {
        // The captured tail is the BACKUP GPT, valid only at the very end of an equal-size disk. A
        // DOS table has no backup copy, so its "tail" is just the last partition's data: never written.
        if (tail === undefined) {
          L.push('    die "this capture has no tail region (backup GPT) for this disk — run sgdisk -e after fixing the table by hand"');
        } else {
          L.push('    if [ "$TSIZE" -eq "$SSIZE" ]; then');
          // 512-byte units: disk sizes are multiples of 512, NOT of 1 MiB — a 1 MiB-unit seek would
          // floor and land the backup GPT up to a MiB too early.
          L.push(`      dd if="$HERE/${RAW_DIRNAME}/${tail.file}" of="$TARGET" bs=512 seek=$(( (SSIZE - ${String(RAW_EDGE_BYTES)}) / 512 )) conv=notrunc,fsync status=none`);
          L.push('    else');
          L.push('      # Larger target: the backup GPT must sit at the NEW end of the disk.');
          L.push('      sgdisk -e "$TARGET"');
          L.push('    fi');
        }
      }
    }
    L.push('    udevadm settle; partprobe "$TARGET"; sleep 2; udevadm settle');
    L.push('    part_path() { lsblk -nlo PATH,PARTN "$TARGET" | awk -v n="$1" \'$2==n {print $1}\'; }');
    L.push('    NEEDS_HAND=0');
    for (const part of [...disk.partitions].sort((a, b) => a.number - b.number)) {
      const raw = files.find((f) => f.kind === 'partition' && f.partition === part.number);
      const image = imageOf(part.number);
      L.push(`    echo "== partition ${String(part.number)} (${sh(part.path).slice(1, -1)}, ${String(part.sizeBytes)} bytes)"`);
      L.push(`    PART="$(part_path ${String(part.number)})"; [ -b "$PART" ] || die "partition ${String(part.number)} did not appear on the target"`);
      if (raw !== undefined) {
        L.push(`    dd if="$HERE/${RAW_DIRNAME}/${raw.file}" of="$PART" bs=1M conv=fsync status=none`);
      } else if (image !== undefined) {
        L.push(`    restic dump "$IMAGE_SNAPSHOT" ${sh(image.path)} | dd of="$PART" bs=4M conv=fsync status=none`);
      } else if (part.fstype === 'ext4' || part.fstype === 'ext3' || part.fstype === 'ext2') {
        const u = part.uuid !== undefined ? ` -U ${sh(part.uuid)}` : '';
        const l = part.label !== undefined ? ` -L ${sh(part.label)}` : '';
        if (part.uuid === undefined) L.push('    echo "   WARNING: original UUID unknown — fix /etc/fstab against blkid.txt after restoring"');
        L.push(`    mkfs.${part.fstype} -F${u}${l} "$PART"`);
      } else if (part.fstype === 'xfs') {
        const u = part.uuid !== undefined ? ` -m uuid=${sh(part.uuid)}` : '';
        L.push(`    mkfs.xfs -f${u} "$PART"`);
      } else if (part.fstype === 'btrfs') {
        const u = part.uuid !== undefined ? ` -U ${sh(part.uuid)}` : '';
        L.push(`    mkfs.btrfs -f${u} "$PART"`);
      } else if (part.fstype === 'swap') {
        const u = part.uuid !== undefined ? ` -U ${sh(part.uuid)}` : '';
        L.push(`    mkswap${u} "$PART"`);
      } else if (part.fstype === 'LVM2_member' || part.fstype === 'crypto_LUKS') {
        L.push(`    echo "   ${part.fstype}: NOT rebuilt — recreate it by hand from ../lvm-*.txt / blkid.txt, then restore files."; NEEDS_HAND=1`);
      } else {
        L.push(
          part.fstype === undefined
            ? '    echo "   no filesystem recorded: structure only"'
            : `    die "partition ${String(part.number)} (${part.fstype}) was not captured raw and this script cannot make it — restore it by hand"`,
        );
      }
    }
    L.push('    [ "$NEEDS_HAND" = 0 ] || die "stopping: a volume needs manual recreation (see above); the table and boot partitions are already written"');
    L.push('    mkdir -p "$MNT"');
    const mounted = [...disk.partitions]
      .filter((p) => p.mountpoint !== undefined && p.fstype !== undefined && p.fstype !== 'swap')
      .sort((a, b) => (a.mountpoint ?? '').split('/').length - (b.mountpoint ?? '').split('/').length);
    for (const p of mounted) {
      const mp = p.mountpoint ?? '/';
      L.push(`    mkdir -p "$MNT${mp === '/' ? '' : mp}" && mount "$(part_path ${String(p.number)})" "$MNT${mp === '/' ? '' : mp}"`);
    }
    L.push('    ;;');
  }
  L.push(
    '  *) die "no capture for source disk $SRC in this directory";;',
    'esac',
    'echo',
    'echo "Disk rebuilt and mounted at $MNT. Now restore the files into it:"',
    'echo "  restic -r <repo> restore <snapshot-id> --target $MNT"',
    'echo "(use the snapshot this directory came from; the file tree is the other half of the restore point)."',
    'echo "Then: unmount everything under $MNT, and boot. BIOS machines need nothing more; on a UEFI"',
    'echo "machine whose firmware lost its entry, see efibootmgr.txt."',
  );
  return `${L.join('\n')}\n`;
}
