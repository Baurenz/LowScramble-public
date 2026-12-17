# LowScramble

A cross-platform, end-to-end-encrypted sync & backup client for Scramble Cloud — TypeScript
monorepo, headless-first: a Node daemon does the real work (`packages/core`/`daemon`), a thin
Electron shell (`apps/desktop`) is the GUI. See `CODEBASE.md` for the code map.

## Project navigation map (auto-loaded every session)

@CODEBASE.md

## Vault context (Obsidian second brain — the project brain)

This repo has its **own** vault, `LowScramble-public` — normally a de-personalized mirror of the
private `LowScramble` repo's vault, but sometimes a direct dev target too (see its own
`DECISIONS.md` ADR-0015). **`HQ.md` is the ROUTER**. Only these two load every session:

@../../obsidian/LowScramble-public/HQ.md

Open work: on "continue / weiter / what's next" read `TODO.md` of the vault on demand (`know_read vault/LowScramble-public/TODO.md`, or `know_find`); it is NOT imported at session start (saves its size on every start).

Read on demand via HQ's routing table — this vault's own `DECISIONS.md` for decisions made in
THIS repo, or the private `LowScramble` vault (linked from this HQ) for everything else: vision,
full roadmap, the complete ADR history, feature specs. Never re-add files to the `@import` block
above without the user explicitly asking.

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
- **A headless Linux daemon host has no display.** Interactive Electron GUI dev/QA happens on a
  machine with a real display — a headless host's role for `apps/desktop` stays
  build/typecheck/tests only.
- **Ground external-tool integration in live verification, not assumption.** This project runs
  real spikes against a live Scramble account / a real Tailscale interface / a real NAS rather than
  trusting documentation alone — e.g. the ADR-0005 conflict policy and the ADR-0007 hardening
  rounds both came from things that only showed up when actually run for real. Keep doing this.
- **Don't guess at the user's home-network topology** (NAS hostnames, LAN IPs, DSM credentials) —
  ask directly rather than network-scanning; it's faster and avoids being invasive.
