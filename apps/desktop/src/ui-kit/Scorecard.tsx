import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Eyebrow } from './Eyebrow';

const TONE: Record<string, string> = {
  default: 'text-foreground',
  signal: 'text-signal-soft',
  danger: 'text-danger',
  ok: 'text-ok',
};

/** One numeral tile: big mono tabular value + a micro-label. */
export function Stat({
  value,
  label,
  tone = 'default',
}: {
  value: ReactNode;
  label: ReactNode;
  tone?: 'default' | 'signal' | 'danger' | 'ok';
}): React.JSX.Element {
  return (
    <div>
      <div className={cn('num text-[length:var(--text-num)] font-semibold leading-none', TONE[tone])}>{value}</div>
      <Eyebrow className="mt-1.5 block">{label}</Eyebrow>
    </div>
  );
}

/** A row of `<Stat>`s — a transfer/vault summary scorecard. */
export function Scorecard({ children, className }: { children: ReactNode; className?: string }): React.JSX.Element {
  return <div className={cn('flex flex-wrap gap-6', className)}>{children}</div>;
}
