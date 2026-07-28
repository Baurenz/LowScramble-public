import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Numbered steps for the add-folder flow.
 *
 * Numbers are used here and nowhere else in the app, because here the content genuinely *is* a
 * sequence: you cannot browse for a folder before you have a vault to put it in, and you cannot
 * confirm before you have chosen a direction. Elsewhere, numbering would be decoration.
 */
export function Stepper({
  steps,
  current,
  onJump,
  className,
}: {
  steps: readonly string[];
  current: number;
  /** Only earlier steps are reachable — jumping forward would skip a required choice. */
  onJump?: (index: number) => void;
  className?: string;
}): React.JSX.Element {
  return (
    <ol className={cn('flex items-center gap-1', className)}>
      {steps.map((step, index) => {
        const done = index < current;
        const active = index === current;
        const reachable = done && onJump !== undefined;

        const body = (
          <>
            <span
              aria-hidden="true"
              className={cn(
                'numeric grid size-4 shrink-0 place-items-center rounded-full text-[10px] leading-none font-semibold',
                active
                  ? 'bg-signal text-signal-ink'
                  : done
                    ? 'bg-signal/20 text-signal'
                    : 'bg-surface-3 text-ink-3',
              )}
            >
              {done ? <Check className="size-2.5" /> : index + 1}
            </span>
            <span className={cn('text-2xs', active ? 'text-ink font-medium' : 'text-ink-3')}>{step}</span>
          </>
        );

        return (
          <li key={step} className="flex items-center gap-1">
            {index > 0 ? <span aria-hidden="true" className="bg-line mr-1 h-px w-4" /> : null}
            {reachable ? (
              <button
                type="button"
                onClick={() => onJump(index)}
                className="hover:bg-surface-2 -mx-1 flex items-center gap-1.5 rounded px-1 py-0.5 transition-colors"
              >
                {body}
              </button>
            ) : (
              <span
                className="flex items-center gap-1.5 px-1 py-0.5"
                {...(active ? { 'aria-current': 'step' as const } : {})}
              >
                {body}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
