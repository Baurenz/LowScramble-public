# Running the daemon as a systemd user service

The daemon is a **user** service, not a system one: it syncs *this user's* folders with *this
user's* Scramble account, and every credential it touches (keystore, bridge password, control
token) belongs to that user. Running it as root would buy nothing and would put vault keys in a
process that can read every home directory on the box.

## 1. Build

```sh
cd ~/git/LowScramble
npm install
npm run build -w @lowscramble/core -w @lowscramble/ipc -w @lowscramble/daemon -w @lowscramble/cli
```

**`npm run build`, not a bare `npx tsc -b`.** The daemon package's `prebuild` writes
`build-stamp.json` — the commit sha and build time this deployment was made from — which the daemon
reports in `status` and which the desktop app shows when you hover its version. `tsc -b` compiles
the same code but skips that step, and the machine then cannot say when it was deployed. Confirm it
before enabling the unit:

```sh
node packages/daemon/dist/index.js --version
# 0.3.0
# built 2026-08-21T01:07:39.252Z from 4454c3f75a1f2beedfaaf9576f865610eaae045f
```

`systemd/launch.sh` finds `../dist/index.js` relative to itself, so the unit needs no other paths.

## 2. Give the daemon its keystore passphrase

On Linux the daemon uses the `encrypted-file` keystore (argon2id + XChaCha20-Poly1305). Its
passphrase is delivered by systemd at start and **never stored in plaintext**:

```sh
mkdir -p ~/.config/scramblesync
umask 077
printf '%s' 'a long random passphrase' > /dev/shm/ks.txt      # tmpfs, not the disk
systemd-creds --user encrypt /dev/shm/ks.txt ~/.config/scramblesync/keystore.cred
shred -u /dev/shm/ks.txt
```

At start systemd decrypts it into `$CREDENTIALS_DIRECTORY/keystore-pass` (0400, ramfs, visible only
to this service). Keep a copy of that passphrase somewhere safe: **without it the keystore, and
therefore every vault key on this device, cannot be opened.** The vaults themselves are recoverable
from their own passphrases; the keystore is not.

Prefer an env var for a quick test instead? `SCRAMBLESYNC_KEYSTORE_PASSPHRASE` works and is read
identically (both sources are `.trim()`ed). It is worse — the environment of a service is readable
by the user's own processes — so use it for experiments, not for the machine that runs 24/7.

## 3. Install and enable

```sh
mkdir -p ~/.config/systemd/user
cp ~/git/LowScramble/packages/daemon/systemd/scramblesync.service ~/.config/systemd/user/
systemctl --user daemon-reload

# First run only: allow the daemon to CREATE the keystore rather than demanding an existing one.
systemctl --user start scramblesync                     # will fail if keystore.enc does not exist…
~/git/LowScramble/packages/daemon/systemd/launch.sh --bootstrap-keystore &   # …so bootstrap once
# (or add --bootstrap-keystore to ExecStart for the first start, then remove it)

systemctl --user enable --now scramblesync

# Keep it running with nobody logged in — the whole point on a headless server:
loginctl enable-linger "$USER"
```

`--bootstrap-keystore` is opt-in on purpose. A missing `keystore.enc` normally means something is
wrong (a wrong `--config-dir`, a share that did not mount), and silently starting with an empty
keystore would report every vault as `ciphertext-only` and generate a fresh bridge password — a
confusing non-failure. Bootstrapping is therefore something you say once, explicitly.

## 4. Check on it

```sh
systemctl --user status scramblesync
journalctl --user -u scramblesync -f          # structured NDJSON, one object per line
lowscramble status                            # the CLI, over the Unix socket
```

The daemon also writes its own rolling log to `~/.config/scramblesync/logs/daemon.log`
(5 MiB × 5 files, secrets redacted by the writer itself). The journal and that file carry the same
records; the file survives a journal rotation and is what to attach to a bug report.

## 5. Cross-device access (ADR-0007, optional)

To let a GUI on another tailnet device drive this daemon:

```sh
umask 077
head -c 32 /dev/urandom | base64 > /dev/shm/token.txt
systemd-creds --user encrypt /dev/shm/token.txt ~/.config/scramblesync/control-token.cred
shred -u /dev/shm/token.txt
```

Then uncomment the `control-token` credential line and the `--tailscale` `ExecStart` in the unit
(and comment out the plain one). The listener binds **only** this host's `100.64.0.0/10` address
and always requires the token — see ADR-0007. Never pass the token as a command-line argument; the
daemon refuses `--token` outright, because `/proc/<pid>/cmdline` is world-readable.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `status=203/EXEC` | `launch.sh` is not executable, or the repo is not at `~/git/LowScramble` (fix the two paths in the unit). |
| `no node binary found` | nvm installed node somewhere the search order missed — set `Environment=SCRAMBLESYNC_NODE=…` in the unit. |
| `No keystore passphrase available` | The credential is missing or was encrypted for a different user/host. Re-run `systemd-creds --user encrypt`. |
| Vaults all show `ciphertext-only` | The daemon opened an *empty* keystore — usually a wrong `--config-dir`, or a bootstrap that ran against the wrong path. |
| `Not logged in to Scramble Cloud` | `scramble-cli` has no session: `lowscramble login`, or `scramble-cli login` in a shell. The bridge cannot start at all without one (it exits immediately rather than answering 401). |
| The CLI cannot find the socket | The daemon and the CLI disagree about `$XDG_RUNTIME_DIR`. Under the user manager it is `/run/user/<uid>`; a shell started outside a session may not have it set. |

## Uninstall

```sh
systemctl --user disable --now scramblesync
rm ~/.config/systemd/user/scramblesync.service
systemctl --user daemon-reload
```

Configuration, keystore and sync state stay in `~/.config/scramblesync/` — removing the service
never touches them, and it never touches your files or your cloud data.

## Mounting a Synology share for a machine backup (`nas-sshfs-readlink-shim.py`)

A Synology's SFTP server answers `READLINK` only for real paths (`/volume1/<share>/…`), never the
virtual `/<share>/…` paths sshfs sends, so **every symlink on a plain sshfs mount of it is
unreadable** and a restic run over that mount ends `incomplete` for ever (verified live 2026-10-01:
3,095 symlinks in one `node_modules/.bin`). The shim sits between sshfs and `ssh` and rewrites only
those requests; file data never passes through it. Example mount unit (user scope, host-local):

```
ExecStart=/usr/bin/sshfs -f -o reconnect,ServerAliveInterval=15,ServerAliveCountMax=3,idmap=user,BatchMode=yes,ssh_command=%h/git/LowScramble/packages/daemon/systemd/nas-sshfs-readlink-shim.py <user>@<nas>:/%I /mnt/nas/%I
```

`NAS_SFTP_REAL_ROOT` (default `/volume1`) names the real root; `NAS_SHIM_LOG=/path` logs one line
per start/exit. It is Python on purpose — a systemd user manager's PATH never includes nvm's `node`.
