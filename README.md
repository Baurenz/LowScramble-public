# LowScramble

A cross-platform **sync & backup client** for [Scramble Cloud](https://scramble.cloud) —
"Synology Drive Client, but for a zero-knowledge, end-to-end-encrypted German cloud, with
**per-person vault keys** and **disk imaging**."

LowScramble does **not** reimplement crypto or sync. It is an **orchestrator** over two
battle-tested tools:

- **`scramble-cli webdav`** — a local WebDAV bridge that performs Scramble's client-side E2E
  encryption on this machine, then talks to Scramble's servers.
- **`rclone`** — drives the actual transfers, and adds a **second, client-side encryption layer**
  (`rclone crypt`) with a key **you** control, **per vault**.

> Scramble is zero-knowledge: whoever holds a vault key can decrypt that vault. LowScramble is
> designed around that fact — see [`SECURITY.md`](SECURITY.md).

## Why two encryption layers?

```
your files ──▶ rclone crypt (key YOU own, per-vault) ──▶ scramble-cli webdav bridge
                                                          (Scramble E2E) ──▶ Scramble Cloud
```

The extra `rclone crypt` layer means a vault is only readable where **its** key is present.
Example: a shared photo vault whose passphrase lives on your partner's machine is, on your
install, **ciphertext-only** — you sync opaque blobs and cannot read them.

## Architecture at a glance

Headless-first. The engine is a **Node daemon** that runs anywhere (including a headless server)
and orchestrates the bridge + rclone. Thin clients talk to it over a **loopback-only** control API.

```
packages/core     shared engine: vaults · transport · sync · settings · secrets · imaging(stub)
packages/daemon   headless service hosting core + local control API   (systemd unit included)
packages/cli      headless control: login · vault · sync now · status · logs
packages/ipc      shared control-API types + client
apps/desktop      Electron thin client (system tray, autostart) over the daemon API
```

Full architecture, decisions, and roadmap live in the project's Obsidian vault (see
[`docs/README.md`](docs/README.md) for the pointer) — this repo keeps only code-facing docs.

## Concepts

- **Vault** — a logically-isolated, independently-keyed store: `{ name, scrambleRemotePath,
  cryptKeyRef, mode, folders[], schedule }`. Modes: `sync` (two-way, `rclone bisync`) or
  `backup` (one-way local→cloud, `rclone sync`). A vault can exist on a device in
  **locked**, **unlocked**, or **ciphertext-only** state.
- **Settings** — **global** (vault definitions *minus keys*, defaults) vs **device-specific**
  (local paths, device name, bandwidth). Non-secret settings sync across your devices via a
  dedicated Scramble control area; **secrets never do**.

## Prerequisites

- **Node 18+** (this repo is developed on Node 24).
- **rclone**, **`@scramble-cloud/cli`** (`npm i -g @scramble-cloud/cli`).
- **FUSE** (Linux) / **WinFsp** (Windows) — for `rclone mount`.
- A **paid/lifetime (Premium)** Scramble account (required for WebDAV/CLI).

- **Expected throughput** is set by the vendor bridge's single-core CPU, **not** your network:
  burst ~2.7 MB/s (stock `scramble-cli`) to ~5.8 MB/s (patched, fast CPU), and a hard **70 GB/day
  upload quota** = ~0.81 MB/s sustained. See vault `features/Throughput-and-Quota.md` + `DECISIONS.md`
  ADR-0011. The bootstrapper ships a CPU patch for the bridge (memoizes its obfuscation decoder,
  ~2x, applied to *your own installed* copy in place, never redistributed).

The app ships a **prerequisite bootstrapper** that detects what's missing and guides installation.

## Status

**Phase 1 in progress** — scaffold, prereq bootstrapper, session/bridge supervision, vault manager,
sync engine, settings-sync, tray + autostart. **Phase 2** (disk imaging) is designed but not yet
implemented — see the vault's `IMAGING.md` (pointer in [`docs/README.md`](docs/README.md)).

## Development

```bash
npm install            # install workspace deps
npm run typecheck      # type-check all packages
npm run build          # build all packages
npm run cli -- status  # run the CLI
```

## License

Private / UNLICENSED — personal project.
