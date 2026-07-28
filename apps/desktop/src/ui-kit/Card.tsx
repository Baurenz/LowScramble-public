import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Eyebrow } from './Eyebrow';

/**
 * A glass section card — the one place content lives. Optional eyebrow / title / trailing action
 * header. Absence-is-signal: render nothing when there is nothing to say, don't render an empty Card.
 */
export function Card({
  eyebrow,
  title,
  action,
  children,
  className,
  ...rest
}: {
  eyebrow?: ReactNode;
  title?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
} & HTMLAttributes<HTMLElement>): React.JSX.Element {
  const hasHeader = eyebrow !== undefined || title !== undefined || action !== undefined;
  return (
    <section className={cn('glass animate-card-in p-4', className)} {...rest}>
      {hasHeader ? (
        <div className="mb-2 flex items-start justify-between gap-3">
          <div>
            {eyebrow !== undefined ? <Eyebrow tone="accent">{eyebrow}</Eyebrow> : null}
            {title !== undefined ? <h2 className="text-lg font-bold tracking-tight">{title}</h2> : null}
          </div>
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}
