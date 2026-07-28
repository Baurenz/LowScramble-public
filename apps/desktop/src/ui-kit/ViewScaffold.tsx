import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Eyebrow } from './Eyebrow';

/**
 * The wrapper every view starts from: an iOS large-title header (optional eyebrow + optional
 * trailing action), then its cards in a consistent stack. New surfaces inherit the Aether 2 look
 * by living inside this — no per-view header styling, ever.
 */
export function ViewScaffold({
  title,
  eyebrow,
  action,
  children,
  className,
}: {
  title: ReactNode;
  eyebrow?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cn('flex flex-col gap-4', className)}>
      <header className="flex flex-wrap items-end justify-between gap-3 px-1">
        <div>
          {eyebrow !== undefined ? <Eyebrow className="mb-1 block">{eyebrow}</Eyebrow> : null}
          <h1 className="text-[length:var(--text-title)] font-extrabold leading-[1.03] tracking-[-0.02em]">
            {title}
          </h1>
        </div>
        {action}
      </header>
      {children}
    </div>
  );
}
