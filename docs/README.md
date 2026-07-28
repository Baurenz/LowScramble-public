# docs/ — moved to the Obsidian vault

**Project documentation is no longer kept in this repo.** The Obsidian vault is the
**single source of truth** for all LowScramble knowledge — architecture, decisions,
roadmap, and vision.

## Where things live now

| What | Vault location (`~/obsidian/LowScramble/`) |
|---|---|
| Front door / index | `HQ.md` |
| Vision · roadmap · tasks · decisions | `VISION.md` · `ROADMAP.md` · `TODO.md` · `DECISIONS.md` |
| Open calls · ideas · completed log | `QUESTIONS.md` · `IDEAS.md` · `DONE.md` |
| Architecture map | `ARCHITECTURE.md` |
| Disk imaging design (Phase 2) | `IMAGING.md` |
| Current feature deep-dive | `features/NAS-Backup-Vaults.md` |
| Session handoff | `SESSION-PLAN.md` |

## What stays in the repo

- `CLAUDE.md` — the rules/instructions Claude auto-loads.
- `CODEBASE.md` — the code-facing navigation map.
- `SECURITY.md` — operational safety rules (secret handling, never-commit policy) — kept git-only
  deliberately so they're available to anyone working in this codebase without vault access. See
  vault `DECISIONS.md` ADR-0008 for the full reasoning.
- `README.md` — setup and prerequisites.

## The rule going forward

When you write or update project documentation, **write it in the vault note**, not here. This
file is a signpost only — do not re-add content to it. See `CLAUDE.md` → "Vault context."
