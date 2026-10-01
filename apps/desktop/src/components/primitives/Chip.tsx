import type { VaultMode } from '@lowscramble/core';
import { ArrowLeftRight, ArrowUp } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { Tone } from '@/store/useAppStore';

/**
 * A small, flat status pill. Square-ish, hairline-bordered, tinted only by tone — deliberately
 * quieter than a shadcn Badge so a row can carry two or three without turning into confetti.
 */
const TONE_CHIP: Record<Tone | 'neutral', string> = {
  neutral: 'border-line text-ink-2 bg-surface-2',
  ok: 'border-state-ok/30 text-state-ok bg-state-ok/10',
  sync: 'border-signal/35 text-signal bg-signal-wash',
  warn: 'border-state-warn/35 text-state-warn bg-state-warn/10',
  error: 'border-state-error/35 text-state-error bg-state-error/10',
  offline: 'border-line text-state-offline bg-surface-2',
};

export function Chip({
  tone = 'neutral',
  children,
  className,
  title,
}: {
  tone?: Tone | 'neutral';
  children: React.ReactNode;
  // `| undefined` on purpose: `exactOptionalPropertyTypes` otherwise rejects forwarding an
  // optional `className` straight through from a wrapper like ModeChip.
  className?: string | undefined;
  title?: string | undefined;
}): React.JSX.Element {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-sm border px-1.5 py-px text-2xs leading-4 font-medium whitespace-nowrap',
        TONE_CHIP[tone],
        className,
      )}
      {...(title !== undefined ? { title } : {})}
    >
      {children}
    </span>
  );
}

/**
 * Direction chip. The wording is the user's, not rclone's: "Two-way" and "Backup".
 *
 * Two-way is the default the user chose, so it is not styled as a warning — but its title always
 * spells out the consequence, because a destructive default has to stay legible.
 */
export function ModeChip({
  mode,
  className,
  destination = 'Scramble Cloud',
  trash = "the vault's trash in the cloud",
}: {
  mode: VaultMode;
  className?: string;
  /** Where this destination sends to, for the tooltip — e.g. "Scramble Cloud" or a direct target's name. */
  destination?: string;
  /** Where a deletion lands, for the tooltip — e.g. "the vault's trash in the cloud" or a direct target's own trash folder. */
  trash?: string;
}): React.JSX.Element {
  if (mode === 'backup') {
    return (
      <Chip
        tone="neutral"
        className={className}
        title={`One way, this device → ${destination}. Files deleted here are moved to ${trash}, never hard-deleted.`}
      >
        <ArrowUp className="size-3" aria-hidden="true" />
        Backup
      </Chip>
    );
  }
  return (
    <Chip tone="neutral" className={className} title="Both directions. A file deleted on either side is deleted on the other.">
      <ArrowLeftRight className="size-3" aria-hidden="true" />
      Two-way
    </Chip>
  );
}
