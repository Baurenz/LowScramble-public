import type { ReactNode } from 'react';
import { AlertCircle, Inbox, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { isOnline } from '@/lib/online';

/** Shared loading / empty / error affordances. */

/** Spinner + label. Default label "Loading…". */
export function LoadingState({ label = 'Loading…', className }: { label?: string; className?: string }): React.JSX.Element {
  return (
    <div className={cn('mt-4 flex items-center gap-2 text-sm text-muted-foreground', className)}>
      <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

/** Alert icon + message (role="alert"); appends an offline hint when offline. */
export function ErrorState({ error, className }: { error: string; className?: string }): React.JSX.Element {
  const offline = !isOnline();
  return (
    <div role="alert" className={cn('mt-4 flex flex-col gap-1 text-sm text-danger', className)}>
      <div className="flex items-start gap-2">
        <AlertCircle className="h-4 w-4 shrink-0 translate-y-0.5" aria-hidden="true" />
        <span>{error}</span>
      </div>
      {offline ? <span className="pl-6 text-xs text-muted-foreground">You appear to be offline — check your connection.</span> : null}
    </div>
  );
}

/** Muted empty-state line. `icon={false}` drops the glyph for inline cases. */
export function EmptyState({
  children,
  icon = true,
  className,
}: {
  children: ReactNode;
  icon?: boolean;
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cn('mt-4 flex items-center gap-2 text-sm text-muted-foreground', className)}>
      {icon ? <Inbox className="h-4 w-4 shrink-0" aria-hidden="true" /> : null}
      <span>{children}</span>
    </div>
  );
}
