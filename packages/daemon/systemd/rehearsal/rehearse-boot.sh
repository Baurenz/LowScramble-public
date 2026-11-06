#!/usr/bin/env bash
# Tier "boot": restore a machine's newest restore point onto a SPARSE IMAGE on this machine, check the
# result against what the snapshot itself says it should be, then BOOT it in qemu (KVM) with NO network.
#
# NO NETWORK is not optional: the restored system carries the real machine's Tailscale identity and
# tunnel credentials. With a network it would join as a second copy of the real machine.
# Usage: rehearse-boot.sh <name>   (reads ~/.config/scramblesync/rehearsal.d/<name>.conf)
set -uo pipefail
NAME="$1"
CFG="${REHEARSAL_CONFIG_DIR:-$HOME/.config/scramblesync/rehearsal.d}"
OUT="${REHEARSAL_RESULTS_DIR:-$HOME/.config/scramblesync/rehearsals}"
CLI="${LOWSCRAMBLE_CLI:-$HOME/git/LowScramble/packages/cli/dist/index.js}"
set -a; . "$CFG/$NAME.conf"; set +a
SCR="${SCRATCH:-/mnt/ssd}/lsrehearsal-$NAME"; mkdir -p "$SCR"
LOG="$OUT/$NAME.boot.log"; SER="$SCR/serial.log"; IMG="$SCR/disk.img"
exec > >(tee "$LOG") 2>&1
say() { echo "[$(date -u +%T)] $*"; }
FAIL=0; fail() { echo "FAIL: $*"; FAIL=1; }
cleanup() { sudo umount -R /mnt/lsrehearsal 2>/dev/null; [ -n "${LOOP:-}" ] && sudo losetup -d "$LOOP" 2>/dev/null; rm -rf "$SCR"; sudo rm -rf /dev/shm/lsrestore; }
trap cleanup EXIT
FREE=$(df --output=avail -B1G "$SCR" | tail -1)
[ "$FREE" -ge "${NEED_GB:-100}" ] || { fail "only ${FREE} GB free in $SCR, need ${NEED_GB:-100}"; exit 1; }

say "image $DISK_BYTES bytes (sparse) → loop"
truncate -s "$DISK_BYTES" "$IMG"; LOOP=$(sudo losetup -f --show -P "$IMG"); say "loop device $LOOP"
say "restoring the newest restore point of $NAME (download ≈ ${NEED_GB:-?} GB, this takes a while)"
node "$CLI" restore "$NAME" --repo "$REPO" --to local --sudo --disk "$LOOP" --passphrase-file "$PASSFILE" --yes-erase "$LOOP" --no-reboot 2>&1 | grep -vE '^\s+\[0[0-9]\] \[[0-9:]+\] [0-9.]+%'
[ "${PIPESTATUS[0]}" = 0 ] || { fail "restore command failed"; exit 1; }

LAYOUT_DIR="$(sudo cat /dev/shm/lsrestore/layout.path 2>/dev/null)"
say "checking the rebuilt disk against the snapshot's own record"
DISKNAME=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['disks'][0]['name'])" "$LAYOUT_DIR/raw/MANIFEST.json")
sudo sfdisk -d "$LOOP" | sed -E "s#$LOOP(p?)#DISK#g" | grep -v '^$' > "$SCR/dst.sfdisk"
sed -E "s#/dev/$DISKNAME#DISK#g" "$LAYOUT_DIR/sfdisk-$DISKNAME.txt" | grep -v '^$' > "$SCR/src.sfdisk"
# the disk can be LARGER than the original (grown VPS): then only last-lba/partition end may differ
if diff -q <(grep -vE '^(last-lba|device):' "$SCR/src.sfdisk") <(grep -vE '^(last-lba|device):' "$SCR/dst.sfdisk") >/dev/null; then say "partition table: identical (disk GUID, every partition GUID/type/start/size)"; else fail "partition table differs"; diff "$SCR/src.sfdisk" "$SCR/dst.sfdisk" | head -6; fi
python3 - "$LOOP" "$LAYOUT_DIR/raw/MANIFEST.json" <<'PY' || FAIL=1
import json, hashlib, subprocess, sys
loop, mf = sys.argv[1:]
m = json.load(open(mf)); bad = 0
for f in m["files"]:
    dev = f"{loop}p{f['partition']}" if f["kind"] == "partition" else loop
    cmd = ["sudo", "tail" if f["kind"] == "tail" else "head", "-c", str(f["bytes"]), dev]
    ok = hashlib.sha256(subprocess.run(cmd, capture_output=True).stdout).hexdigest() == f["sha256"]
    print(("ok   " if ok else "DIFF ") + f["file"] + (" byte-identical to the captured copy" if ok else "")); bad += not ok
sys.exit(1 if bad else 0)
PY
for p in $(lsblk -nro NAME,FSTYPE "$LOOP" | awk '$2 ~ /^ext[234]$/ {print $1}'); do sudo e2fsck -fn "/dev/$p" >/dev/null 2>&1 && say "fsck /dev/$p clean" || fail "fsck /dev/$p reported problems"; done
sudo mkdir -p /mnt/lsrehearsal; sudo mount -o ro "${LOOP}p$ROOT_PART" /mnt/lsrehearsal || fail "cannot mount the restored root"
[ -f /mnt/lsrehearsal/etc/fstab ] && say "/etc/fstab present; $(sudo find /mnt/lsrehearsal -xdev 2>/dev/null | wc -l) files on the restored root; kernels: $(ls /mnt/lsrehearsal/boot 2>/dev/null | grep -c vmlinuz)" || fail "no /etc/fstab on the restored root"
sudo umount /mnt/lsrehearsal

[ "$FAIL" = 0 ] || { say "skipping the boot test: the restore did not verify"; exit 1; }
say "booting in qemu (KVM, no network, copy-on-write layer; the image is never modified)"
QARGS=(-machine "pc,accel=kvm" -cpu host -m "${BOOT_RAM_MB:-4096}" -smp 2 -display none -monitor none -nic none -snapshot -serial "file:$SER")
if [ "${BOOT:-bios}" = uefi ]; then cp /usr/share/OVMF/OVMF_VARS_4M.fd "$SCR/vars.fd"; QARGS+=(-machine q35,accel=kvm -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd -drive if=pflash,format=raw,file="$SCR/vars.fd"); fi
sudo qemu-system-x86_64 "${QARGS[@]}" -drive file="$LOOP",format=raw,if=virtio &
T0=$(date +%s); VERDICT="TIMEOUT: no login prompt in ${BOOT_TIMEOUT_S:-900}s"
while [ $(( $(date +%s) - T0 )) -lt "${BOOT_TIMEOUT_S:-900}" ]; do
  grep -qE 'login: *$' "$SER" 2>/dev/null && { VERDICT="BOOTED to a login prompt in $(( $(date +%s) - T0 ))s"; break; }
  grep -qiE 'Kernel panic|grub rescue|No bootable|no such partition|You are in emergency mode' "$SER" 2>/dev/null && { VERDICT="FAILED: $(grep -iE 'Kernel panic|grub rescue|No bootable|no such partition|emergency' "$SER" | head -1 | cut -c1-120)"; break; }
  sleep 5
done
sudo pkill -f "qemu-system-x86_64.*$LOOP"; sleep 2
say "BOOT VERDICT: $VERDICT"; cp "$SER" "$OUT/$NAME.serial.log" 2>/dev/null
case "$VERDICT" in BOOTED*) exit 0;; *) exit 1;; esac
