import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * A data row: fixed-width leading (time / status label), a flexible title, and an optional
 * trailing control. `tone="overdue"` lights it with the danger fill + inset border. Pass
 * `onClick` to make the whole row a button.
 */
export function Row({
  leading,
  title,
  trailing,
  tone = 'default',
  onClick,
  className,
}: {
  leading?: ReactNode;
  title: ReactNode;
  trailing?: ReactNode;
  tone?: 'default' | 'overdue';
  onClick?: () => void;
  className?: string;
}): React.JSX.Element {
  const cls = cn(
    'flex w-full items-center gap-3 rounded-[var(--radius-row)] px-2.5 py-2 text-left',
    tone === 'overdue' && 'bg-danger-soft shadow-[inset_0_0_0_1px_var(--danger)]',
    onClick !== undefined && 'transition-colors hover:bg-surface-raised',
    className,
  );
  const inner = (
    <>
      {leading !== undefined ? <span className="w-14 shrink-0">{leading}</span> : null}
      <span className="min-w-0 flex-1 text-sm">{title}</span>
      {trailing}
    </>
  );
  return onClick !== undefined ? (
    <button type="button" onClick={onClick} className={cls}>
      {inner}
    </button>
  ) : (
    <div className={cls}>{inner}</div>
  );
}
