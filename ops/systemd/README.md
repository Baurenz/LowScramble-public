# Vendor-CLI system units (scramble-cli webdav bridge + rclone mount)

**This is a different layer from `packages/daemon/systemd/scramblesync.service`:**
that's LowScramble's own headless sync daemon, running as a **systemd --user** unit.
The units here run the third-party **`scramble-cli`** binary directly (not through the
daemon) to expose Scramble Cloud as a local WebDAV bridge plus an rclone FUSE mount —
useful for consumers that want a plain mounted filesystem or a WebDAV endpoint instead
of going through LowScramble's own sync engine (an SMB re-share for other devices on the
LAN, or another local process that just wants to read/write files directly). They are
**system** units (`/etc/systemd/system`, `User=`/`Group=` inside `[Service]`), not user
units, because they need `After=network-online.target` ordering at boot before any user
session exists — a systemd `--user` manager cannot order against a system target (see
the daemon's own README for why its unit deliberately avoids that dependency).

## Files

- `scramble-webdav.service` — `scramble-cli webdav --host 127.0.0.1 -p 1901`, the local
  WebDAV bridge to Scramble Cloud.
- `scramble-webdav.service.d/10-leak-mitigation.conf` — `RuntimeMaxSec=6h`, recycles the
  bridge before a known socket leak (~1900 sockets/11h) exhausts kernel TCP buffers and
  cripples the whole box's download speed.
- `scramble-webdav.service.d/20-tmpdir.conf` — pins `TMPDIR=/var/tmp/scramble` (disk)
  instead of the default `/tmp` (often tmpfs/RAM) — a large upload staged fully in RAM
  can exhaust memory and crash the box.
- `scramble-mount.service` — `rclone mount scrambleshare: ~/scramble` (VFS cache, full
  mode, 20G/168h), depends on `scramble-webdav.service`.
- `scramble-tmp-cleanup.service`/`.timer` — purges upload-staging files older than 30min
  from `/var/tmp/scramble` every 15min, as a second line of defense against the same
  staging-file leak `20-tmpdir.conf` works around.

## Install

`scramble-mount.service` and `scramble-webdav.service` use the `<your-username>` /
`%h` placeholder pattern described in each unit file — replace `User=<your-username>`
and `Group=<your-username>` with the account that should own the bridge and mount
before installing; every path then resolves off that account's home directory
automatically via the `%h` specifier.

```sh
sudo cp ops/systemd/scramble-mount.service ops/systemd/scramble-webdav.service \
        ops/systemd/scramble-tmp-cleanup.service ops/systemd/scramble-tmp-cleanup.timer \
        /etc/systemd/system/
sudo mkdir -p /etc/systemd/system/scramble-webdav.service.d
sudo cp ops/systemd/scramble-webdav.service.d/*.conf /etc/systemd/system/scramble-webdav.service.d/
sudo systemctl daemon-reload
sudo systemctl enable --now scramble-webdav.service scramble-mount.service scramble-tmp-cleanup.timer
```
