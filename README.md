# LowScramble

**The sync client [Scramble Cloud](https://scramble.cloud) hasn't shipped yet.**

Scramble's own desktop app is a browser-mirror file list with a WebDAV toggle — no folder pairs, no
scheduled sync, no conflict handling. Independent reviews say the same thing: *"no sync client yet,
though it should be on the roadmap."* LowScramble is that missing piece: a real, continuous,
cross-platform sync & backup client — "Dropbox/Nextcloud client, but for a zero-knowledge,
end-to-end-encrypted cloud, with per-vault keys."

It's built entirely on Scramble's own officially-documented integration path (WebDAV + rclone) —
this isn't a workaround, it's using the door they built.

## What it does

- **Continuous two-way or one-way sync**, per folder, on a schedule — not "open the app and click
  upload."
- **Conflicts never guess a winner.** Both versions are kept (`.conflict1`/`.conflict2`), always;
  you resolve explicitly.
- **Daily upload quota is a first-class citizen.** LowScramble tracks Scramble's rolling 24h upload
  allowance and paces large uploads across days instead of failing partway through.
- **Runs everywhere**: a headless daemon (Linux server, systemd unit included) plus a desktop app
  (Windows/macOS/Linux) that can drive daemons on other devices remotely over Tailscale — SSH into
  a home server, add a daemon there, manage it from your laptop.
- **A CLI for scripting and headless boxes** — full parity with the desktop app's control surface.
- **Per-vault client-side encryption on top of Scramble's own E2E**, optional, your key — see
  [Why two encryption layers?](#why-two-encryption-layers) below.

## Why two encryption layers?

LowScramble does **not** reimplement crypto or sync — it orchestrates two battle-tested tools:

```
your files ──▶ rclone crypt (key YOU own, per-vault) ──▶ scramble-cli webdav bridge
                                                          (Scramble E2E) ──▶ Scramble Cloud
```

- **`scramble-cli webdav`** — Scramble's own official CLI, running a local WebDAV bridge that
  performs Scramble's client-side E2E encryption, then talks to their servers.
- **`rclone`** — drives the actual transfers, and can add a *second*, client-side encryption layer
  (`rclone crypt`) with a key **you** control, **per vault**. Optional: a vault defaults to
  Scramble's own E2E alone.

The extra layer means a vault is only readable where *its* key is present. Example: a shared photo
vault whose passphrase lives on someone else's machine is, on your install, ciphertext-only — you
sync opaque blobs and cannot read them.

> Scramble itself is zero-knowledge: whoever holds a vault key can decrypt that vault. LowScramble
> is designed around that fact — see [`SECURITY.md`](SECURITY.md).

## Architecture at a glance

Headless-first. A **Node daemon** runs anywhere — including a headless server with no display — and
does the real work. Thin clients (desktop app, CLI) talk to it over a local control API.

```
packages/core     shared engine: vaults · transport · sync · settings · secrets
packages/daemon   headless service hosting core + the control API   (systemd unit included)
packages/cli      headless control: login · vault · sync now · status · logs
packages/ipc      shared control-API types + client (Unix socket, or Tailscale TCP for remote devices)
apps/desktop      Electron client (system tray, autostart) — talks to any daemon over the same API
```

## Concepts

- **Vault** — a logically-isolated, independently-keyed store. Modes: `sync` (two-way, `rclone
  bisync`) or `backup` (one-way local→cloud, `rclone sync`).
- **Folder pair** — maps *any* local path to a vault — a laptop folder, or a locally-mounted NAS
  share (auto-detected). Add multiple pairs across multiple devices to sync a whole fleet: PC↔cloud
  directly, PC↔NAS↔cloud, or (planned) a daemon running natively on the NAS itself.
- **Settings** — split into **global** (vault definitions minus keys — this is the only thing that
  syncs between your devices) and **device-specific** (local paths, device name). Secrets never
  leave the device they're on.

## Prerequisites

- **Node 18+**
- **rclone**
- **[`@scramble-cloud/cli`](https://docs.scramble.cloud/en/cli/)** — Scramble's own official CLI:
  `npm install -g @scramble-cloud/cli`
- **FUSE** (Linux) / **WinFsp** (Windows) — for `rclone mount`
- A **Premium** Scramble account — WebDAV (and therefore this whole project) requires Premium;
  Freemium accounts don't have API access to sync against.

## Getting started

```bash
npm install
npm run typecheck && npm run build
npm run cli -- login          # authenticate with Scramble
npm run cli -- status
```

Desktop app (Electron, all three OSes) — signed installers aren't published yet, build from source:

```bash
npm run build -w @lowscramble/desktop
npm run dev -w @lowscramble/desktop     # or: npm run package -w @lowscramble/desktop
```

Headless server (Linux, no display needed) — see
[`packages/daemon/systemd/README.md`](packages/daemon/systemd/README.md) for a systemd unit, or run
the daemon directly:

```bash
npm run build -w @lowscramble/daemon
node packages/daemon/dist/index.js
```

Self-hosting the WebDAV bridge / rclone mount as standalone systemd units (outside the daemon) is
also supported — see [`ops/systemd/`](ops/systemd/).

## Performance patch (experimental, off the beaten path)

Throughput is capped by the vendor bridge's single-core CPU, not your network or Scramble's
servers — most of that cost is the bridge's own obfuscation decoder, not the actual encryption.
LowScramble includes an **optional, experimental** runtime patch that memoizes that decoder in
your own locally-installed `scramble-cli` copy (~2x throughput in testing). It:

- **Never modifies or redistributes Scramble's code** — it patches your own local install, in
  place, and only ever falls back to the stock, unpatched binary if anything about the target looks
  unexpected.
- Is **unofficial and unsupported by Scramble** — this is reverse-engineered performance work, not
  a sanctioned integration, and carries some risk under their terms.
- Currently applies automatically when it can verify itself safe. **An explicit per-device opt-in
  toggle (default OFF) is landing before this repo becomes public** — if you're trying this today,
  understand that it's on by default for now.

There's also a hard **daily upload quota** independent of the patch (Scramble's own limit, not
LowScramble's) — the sync engine paces around it automatically.

## Status

- **Core, daemon, CLI, IPC**: fully implemented and tested.
- **Desktop app**: fully wired up (login, dashboard, activity, conflicts, settings, tray) — not yet
  code-signed or auto-updating; no installer artifacts published yet.
- **NAS-native sync** (daemon running directly on a Synology/QNAP box, not just a PC that mounts
  one): planned, not yet built.
- Currently developed **privately** while licensing questions around the performance patch (above)
  get resolved — see [`SECURITY.md`](SECURITY.md).

## Contributing

Not yet open for external PRs — this repo is being prepared for a public release. Security-critical
code (crypto, secrets, IPC) gets an adversarial review before merge; that bar carries over once this
opens up.

## License

MIT — see [LICENSE](LICENSE).
