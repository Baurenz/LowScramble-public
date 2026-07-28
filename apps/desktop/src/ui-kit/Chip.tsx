import type { ReactNode } from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const chip = cva(
  'inline-flex items-center gap-1.5 rounded-pill font-data text-[10px] font-bold uppercase tracking-[0.06em] px-2.5 py-1',
  {
    variants: {
      variant: {
        signal: 'bg-signal text-signal-ink',
        danger: 'border border-danger/40 bg-danger-soft text-danger',
        ok: 'border border-ok/40 text-ok',
        muted: 'bg-surface-raised text-muted-foreground',
        /** Provenance / paths: normal case, data face, violet-tinted. */
        data: 'border border-signal/30 bg-signal/10 text-signal-soft normal-case tracking-normal',
      },
    },
    defaultVariants: { variant: 'muted' },
  },
);

/** A pill: status/priority badge (signal/danger/ok/muted) or a data chip (paths). */
export function Chip({
  children,
  variant,
  className,
}: { children: ReactNode; className?: string } & VariantProps<typeof chip>): React.JSX.Element {
  return <span className={cn(chip({ variant }), className)}>{children}</span>;
}
