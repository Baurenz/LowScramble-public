# LowScramble

A cross-platform, end-to-end-encrypted sync & backup client for Scramble Cloud — TypeScript
monorepo, headless-first: a Node daemon does the real work (`packages/core`/`daemon`), a thin
Electron shell (`apps/desktop`) is the GUI. See `CODEBASE.md` for the code map.

## Project navigation map (auto-loaded every session)

@CODEBASE.md

## Vault context (Obsidian second brain — the project brain)

The vault is the **single source of truth** for all project documentation — architecture,
decisions, roadmap, vision. **`HQ.md` is the ROUTER** — its routing table says which
vault file to read for which topic. Only these two load every session:

@../../obsidian/LowScramble/HQ.md
@../../obsidian/LowScramble/TODO.md

Read on demand — ONE file at a time, via HQ's routing table: `VISION.md` (the pitch),
`ROADMAP.md` (detailed phase status), `DECISIONS.md` (all ADRs), `QUESTIONS.md` (open calls
awaiting Laurenz), `IDEAS.md` (future concepts), `DONE.md` (completed log), `FEEDBACK.md`,
`SESSION-PLAN.md`, `ARCHITECTURE.md`, `IMAGING.md`, `features/*` (e.g. `NAS-Backup-Vaults.md`).
Never re-add files to the `@import` block above without the user explicitly asking.

**Writing docs (single-source rule):** when you write or update ANY project documentation —
architecture, a decision, roadmap status — write it in the vault, **never** in repo `docs/`.
Repo `docs/README.md` is a retired pointer stub. Only code-facing files stay in the repo:
`CODEBASE.md` (the code map), `SECURITY.md` (operational safety rules — deliberately git-only,
see vault `DECISIONS.md` ADR-0008), `README.md` (setup/prereqs).

## Working rules

- **Security-critical code gets an adversarial multi-agent review before push, not just a
  self-review.** Crypto, secrets, local/remote IPC. This caught 19 real defects (12 + 6 + 1)
  across two rounds in the project's first day — including a high-severity one where the code's
  own "hardening" comment was itself wrong. Non-negotiable for this project.
- **Never commit secrets.** `.gitignore` hard-excludes `MasterKey*`/`*.scramble`/`rclone.conf`/
  `.env`/`keystore.enc`/`secrets/`. If one is ever found in git history: stop, rotate it, scrub
  history. Full rules in `SECURITY.md`.
- **Typecheck + test before every commit that touches `packages/*` or `apps/*`:**
  `npx tsc -b --force packages/core packages/ipc packages/daemon packages/cli` then
  `node --test "packages/{core,ipc}/dist/**/*.test.js"`.
- **esprimo has no display.** Interactive Electron GUI dev/QA happens on the Windows laptop
  ("lauzen") or any machine with a real display — esprimo's role for `apps/desktop` stays
  build/typecheck/tests only.
- **Ground external-tool integration in live verification, not assumption.** This project runs
  real spikes against the live Scramble account / real Tailscale interface / real NAS rather than
  trusting documentation alone — e.g. the ADR-0005 conflict policy and the ADR-0007 hardening
  rounds both came from things that only showed up when actually run for real. Keep doing this.
- **Don't guess at the user's home-network topology** (NAS hostnames, LAN IPs, DSM credentials) —
  ask directly rather than network-scanning; it's faster and avoids being invasive.
