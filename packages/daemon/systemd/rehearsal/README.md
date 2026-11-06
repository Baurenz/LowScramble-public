# Restore rehearsals

Proves restore points actually restore, on the machine with spare capacity (homeserver), without touching the
real machines. `scramblesync-rehearsal.timer` ticks every 15 min; `rehearsal-tick.sh` does at most one job per
tick and ONLY when idle (local backups parked behind the upload allowance for long enough, load low).

* **tier `boot`** (`rehearse-boot.sh`) — restore the newest restore point onto a sparse image, compare partition
  table + boot partitions to the snapshot's own record, fsck, then boot it in qemu/KVM **with no network**
  (the restored system carries the real machine's Tailscale/tunnel identity — a network would make a second copy).
* **tier `sample`** — `lowscramble verify`: reads a rotating 1/N slice of the repository (`restic check
  --read-data-subset`) and does a `--verify` restore of sample paths. N runs cover everything.

Config: `~/.config/scramblesync/rehearsal.d/<name>.conf` (see the examples in the vault). Results:
`~/.config/scramblesync/rehearsals/results.ndjson` (+ `<name>.boot.log`, `<name>.serial.log`).
Install: symlink the two units into `~/.config/systemd/user/`, `systemctl --user enable --now scramblesync-rehearsal.timer`.
Honest limits: a rehearsal that starts shortly before the backup resumes shares the single-core bridge with it
(bounded by `NEED_MINUTES`); LVM roots and Windows cannot be boot-tested yet (see vault `Whole-Device-Restore`).
