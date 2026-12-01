import type { MachineBackupStatus, ProofTier } from '@lowscramble/ipc';

/**
 * What a machine card says about "was this restore point ever TESTED?" — pure, so the honesty rules
 * are unit-tested instead of living in JSX.
 *
 *  - `proof` absent  → the daemon is older than this feature: we know NOTHING, say so, never "untested"
 *    and certainly never green.
 *  - `untested`      → "Not tested yet", neutral. Never green.
 *  - `failed`        → red, with the failure; outranks an older success.
 *  - `stale`         → amber: it worked once, not recently enough.
 *  - `fresh`         → green, and "on an older point" when newer restore points exist than the tested one.
 */
export type ProofTone = 'ok' | 'warn' | 'error' | 'idle';

export interface ProofLine {
  tone: ProofTone;
  text: string;
  /** A second, quieter sentence (the failure message, or the "older point" caveat). */
  detail?: string;
}

const TIER_LABEL: Record<ProofTier, string> = {
  readable: 'Readable',
  restored: 'Restore verified',
  booted: 'Boot tested',
  drilled: 'Rebuilt from scratch',
};

export function tierLabel(tier: ProofTier): string {
  return TIER_LABEL[tier];
}

function ago(days: number | undefined): string {
  if (days === undefined || days <= 0) return 'today';
  return days === 1 ? '1 day ago' : `${String(days)} days ago`;
}

export function proofLine(machine: Pick<MachineBackupStatus, 'proof'>): ProofLine {
  const p = machine.proof;
  if (p === undefined) return { tone: 'idle', text: 'Test status unknown — this daemon predates restore tests' };
  switch (p.state) {
    case 'untested':
      return { tone: 'idle', text: 'Not tested yet — a restore point that exists is not yet one that restores' };
    case 'failed': {
      const f = p.failure;
      return {
        tone: 'error',
        text: f !== undefined ? `${TIER_LABEL[f.tier]} test FAILED` : 'A restore test failed',
        ...(f !== undefined ? { detail: f.message } : {}),
      };
    }
    case 'stale':
    case 'fresh': {
      const label = p.tier !== undefined ? TIER_LABEL[p.tier] : 'Tested';
      const when = ago(p.ageDays);
      const newer = p.newerPoints ?? 0;
      const caveat =
        newer > 0
          ? `proven on an older restore point; ${String(newer)} newer ${newer === 1 ? 'one has' : 'ones have'} not been tested`
          : undefined;
      return {
        tone: p.state === 'stale' || newer > 0 ? 'warn' : 'ok',
        text:
          p.state === 'fresh'
            ? `${label} ${when}${caveat !== undefined ? ` — ${caveat}` : ''}`
            : `${label} ${when} — test is out of date`,
        ...(caveat !== undefined && p.state === 'stale' ? { detail: caveat } : {}),
        ...(p.newerPoints === undefined ? { detail: 'Could not confirm the tested restore point is still the newest one.' } : {}),
      };
    }
  }
}
