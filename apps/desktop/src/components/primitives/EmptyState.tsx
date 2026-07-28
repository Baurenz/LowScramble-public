import { cn } from '@/lib/utils';

/**
 * An empty screen is an invitation to act, not a shrug.
 *
 * Every use of this names what is missing, explains in one line what the thing is for, and offers
 * the action that fills it. There is no illustration and no exclamation mark.
 */
export function EmptyState({
  icon: Icon,
  title,
  body,
  action,
  className,
}: {
  icon?: React.ComponentType<{ className?: string }>;
  title: string;
  body: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cn('flex flex-col items-center px-6 py-14 text-center', className)}>
      {Icon !== undefined ? (
        <span className="border-line text-ink-3 mb-4 grid size-10 place-items-center rounded-lg border">
          <Icon className="size-4" />
        </span>
      ) : null}
      <h3 className="text-ink text-md font-semibold tracking-tight">{title}</h3>
      <p className="text-ink-3 mt-1.5 max-w-sm text-xs leading-relaxed">{body}</p>
      {action !== undefined ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}
