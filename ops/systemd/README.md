# Vendor-CLI system units (scramble-cli webdav bridge + rclone mount)

Migrated from `cloudlowry` on 2026-07-26 — these were tracked there by accident (the
first git repo that happened to be tracking esprimo systemd units when the iOS SMB
share was set up on 2026-07-21), not because they belong to cloudlowry conceptually.
cloudlowry is reserved for cross-cutting host/account monitors that don't belong to
any single project; this deployment is entirely LowScramble's.

**This is a different layer from `packages/daemon/systemd/scramblesync.service`:**
that's LowScramble's own headless sync daemon, running as a **systemd --user** unit.
The units here run the third-party **`scramble-cli`** binary directly (not through the
daemon) to expose Scramble Cloud as a local WebDAV bridge + rclone FUSE mount — used by
the iOS/iPadOS Files SMB share and by other direct consumers (e.g. party-api's photo
uploads shell out to `scramble-cli` directly). They are **system** units (`/etc/systemd/system`,
`User=lowry` inside `[Service]`), not user units, because they need
`After=network-online.target` ordering at boot before any user session exists — a
systemd `--user` manager cannot order against a system target (see the daemon's own
README for why its unit deliberately avoids that dependency).

## Files

- `scramble-webdav.service` — `scramble-cli webdav --host 127.0.0.1 -p 1901`, the local
  WebDAV bridge to Scramble Cloud.
- `scramble-webdav.service.d/10-leak-mitigation.conf` — `RuntimeMaxSec=6h`, recycles the
  bridge before a known socket leak (~1900 sockets/11h) exhausts kernel TCP buffers and
  cripples the whole box's download speed. Diagnosed + fixed 2026-07-22.
- `scramble-webdav.service.d/20-tmpdir.conf` — pins `TMPDIR=/var/tmp/scramble` (disk)
  instead of the default `/tmp` (tmpfs/RAM) — a large upload staged fully in RAM could
  exhaust memory and crash the box. Fixed 2026-07-22.
- `scramble-mount.service` — `rclone mount scrambleshare: ~/scramble` (VFS cache, full
  mode, 20G/168h), depends on `scramble-webdav.service`.
- `scramble-tmp-cleanup.service`/`.timer` — purges upload-staging files older than 30min
  from `/var/tmp/scramble` every 15min. Added 2026-07-26 after a permanently-failing
  upload retry loop leaked ~46G of orphaned staging copies over ~5 days and filled the
  disk to 100%, breaking every job on the box (see cloudlowry's `disk-guard` job, added
  the same day as a second line of defense).

## Install / update on esprimo

```sh
sudo cp ops/systemd/scramble-mount.service ops/systemd/scramble-webdav.service \
        ops/systemd/scramble-tmp-cleanup.service ops/systemd/scramble-tmp-cleanup.timer \
        /etc/systemd/system/
sudo mkdir -p /etc/systemd/system/scramble-webdav.service.d
sudo cp ops/systemd/scramble-webdav.service.d/*.conf /etc/systemd/system/scramble-webdav.service.d/
sudo systemctl daemon-reload
sudo systemctl enable --now scramble-webdav.service scramble-mount.service scramble-tmp-cleanup.timer
```

Not migrated here (deliberately): `samba-smb.conf`, `smbguard.nft`, `smbguard.service`
stay in `cloudlowry/systemd/` — general-purpose Tailscale-only SMB + firewall infra that
happens to serve one `[Scramble]` share stanza among potentially others, not specific
enough to this project to move.
