import type { Tone } from '@/store/useAppStore';
import { cn } from '@/lib/utils';
import { TONE_BG } from './Led';

/**
 * The work surface's only container.
 *
 * Panels are hairline-bordered plates, not floating cards: no drop shadow, minimal radius. A panel
 * may carry a **spine** — a 2px coloured edge on its left — which is how a wall of vaults reads as
 * a stack of labelled cartridges rather than a list of boxes.
 */
export function Panel({
  spine,
  className,
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement> & { spine?: Tone }): React.JSX.Element {
  return (
    <div
      className={cn('bg-surface border-line relative overflow-hidden rounded-lg border', className)}
      {...rest}
    >
      {spine !== undefined ? (
        <span aria-hidden="true" className={cn('absolute inset-y-0 left-0 w-[2px]', TONE_BG[spine])} />
      ) : null}
      {children}
    </div>
  );
}

/** An engraved section label with a hairline that runs to the end of the row. */
export function SectionLabel({
  children,
  trailing,
  className,
}: {
  children: React.ReactNode;
  trailing?: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cn('flex items-center gap-3', className)}>
      <span className="eyebrow shrink-0">{children}</span>
      <span aria-hidden="true" className="bg-line h-px flex-1" />
      {trailing !== undefined ? <span className="shrink-0">{trailing}</span> : null}
    </div>
  );
}
