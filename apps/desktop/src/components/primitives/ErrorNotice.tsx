import { AlertTriangle, Info } from 'lucide-react';
import type { DescribedError } from '@/lib/errors';
import { cn } from '@/lib/utils';

/**
 * How a `ControlErrorCode` looks on screen.
 *
 * Two registers, chosen by whether the user can do anything about it: an *actionable* problem is
 * amber and carries its remedy; a daemon-side failure is red and points at the log. Neither
 * apologises, and neither hides the daemon's own message — that message is often the only place
 * the failing path appears.
 */
export function ErrorNotice({
  error,
  action,
  className,
}: {
  error: DescribedError;
  action?: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  const tone = error.actionable
    ? 'border-state-warn/30 bg-state-warn/8 text-state-warn'
    : 'border-state-error/30 bg-state-error/8 text-state-error';
  const Icon = error.actionable ? Info : AlertTriangle;

  return (
    <div className={cn('rounded-lg border p-3', tone, className)} role="alert">
      <div className="flex gap-2.5">
        <Icon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-ink text-xs font-semibold">{error.title}</p>
          {error.detail !== undefined ? (
            <p className="selectable text-ink-2 numeric text-2xs break-words">{error.detail}</p>
          ) : null}
          {error.hint !== undefined ? <p className="text-ink-3 text-2xs">{error.hint}</p> : null}
          {action !== undefined ? <div className="pt-1.5">{action}</div> : null}
        </div>
      </div>
    </div>
  );
}

/**
 * The one-line, non-blocking variant: used inside a row where a full notice would be too loud.
 */
export function InlineError({ text, className }: { text: string; className?: string }): React.JSX.Element {
  return (
    <p className={cn('text-state-error flex items-center gap-1.5 text-2xs', className)}>
      <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
      <span className="selectable truncate" title={text}>
        {text}
      </span>
    </p>
  );
}
