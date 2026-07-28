import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * Micro-label: 10px mono, uppercase, tracked. Data-face by rule.
 * `tone="accent"` for a section head, "muted" (default) for a field label.
 */
export function Eyebrow({
  children,
  tone = 'muted',
  className,
}: {
  children: ReactNode;
  tone?: 'muted' | 'accent';
  className?: string;
}): React.JSX.Element {
  return (
    <span
      className={cn(
        'font-data text-[10px] font-bold uppercase tracking-[0.14em]',
        tone === 'accent' ? 'text-signal-soft' : 'text-faint-foreground',
        className,
      )}
    >
      {children}
    </span>
  );
}
