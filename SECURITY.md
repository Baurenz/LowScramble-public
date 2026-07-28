# Security model

LowScramble handles keys that can decrypt your entire cloud. These rules are **non-negotiable**
and are enforced in code, config, and CI.

## Threat model in one paragraph

Scramble Cloud is **zero-knowledge**: Scramble cannot read your data, but **whoever holds a vault
key can**. LowScramble adds a *second* client-side layer (`rclone crypt`) with keys **you** own,
scoped **per vault**, so that possession of one vault's key never grants access to another — and a
device that lacks a vault's key holds only ciphertext. Treat Scramble as an **offsite copy, not the
source of truth.**

## Hard rules

1. **Never commit secrets.** `.gitignore` hard-excludes `MasterKey*`, `*.scramble`, `*.key`,
   `rclone.conf`, `.env`, `secrets/`, `keystore.enc`, `webdav-password*`. The Scramble
   **master key must never enter git.** If it is ever found in history: **stop, rotate it, scrub
   history** before any further work.
2. **Secrets live in a `SecretStore`, never in plaintext config.**
   - Desktop → OS keychain (Windows Credential Manager / macOS Keychain / Linux Secret Service).
   - **Headless server** (no Secret Service) → **encrypted-file** backend (argon2id +
     XChaCha20-Poly1305); the unlock passphrase is delivered at service start via systemd
     `LoadCredentialEncrypted`, **never** written to disk in plaintext.
   - Per-vault crypt passwords are **injected into rclone via environment at spawn time**
     (`RCLONE_CONFIG_<remote>_PASSWORD`), never written into `rclone.conf`.
3. **Per-vault keys.** A vault you are not meant to read must have its key **absent** from your
   install; only ciphertext is synced for it (`ciphertext-only` state).
4. **Secrets never sync.** The settings-sync channel (`/_scramblesync/…` on Scramble) carries
   **global, non-secret** config only — vault *definitions minus keys*. Keys and device secrets
   are excluded by type, not by convention: the synced `GlobalVaultDef` type cannot hold key
   material.
5. **Never delete local data as "moved to cloud"** without an explicit, confirmed user action.
   Cloud is a copy. One-way `backup` vaults use non-destructive rclone options; destructive
   operations require confirmation.
6. **Local control API is loopback-only.** The daemon binds `127.0.0.1` (or a unix socket / named
   pipe) with a per-session bearer token. It is never exposed off-host.

7. **The patched `scramble-cli` bundle is the E2E crypto client — treat it as trusted code, and
   never commit it.** For throughput, LowScramble memoizes the obfuscation string-decoder in the
   vendor's *installed* bundle (46% of the bridge's CPU; ~2x — see `DECISIONS.md` ADR-0011). Rules:
   patch the user's own installed artefact **in place** (never a copy in git — `.gitignore` should
   cover `scramble-cli*.js`); the patcher must **fail closed** (verify the patch anchor structurally,
   refuse an unrecognised build and fall back to the stock bundle, then round-trip byte-verify an
   upload before marking the install healthy); and read the `@scramble-cloud/cli` `LICENSE` before
   distributing any patcher. The patch changes only CPU behaviour of the decoder — it does **not**
   touch the crypto, the wire protocol, quota, or licensing.

## The `MasterKey.scramble` file in this repo folder

A `MasterKey.scramble` currently sits in the working tree. It is **gitignored** and will never be
committed. Recommended: relocate it to a locked directory outside the repo
(`~/.config/scramblesync/keys/`, `chmod 600`) or into the OS keystore. **Do not lose it** — it is
account-level key material.

## Reporting

Please use GitHub's private security advisory feature to report vulnerabilities, rather than
opening a public issue.
