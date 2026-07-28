import { cn } from '@/lib/utils';

/**
 * A single-value slider on a native `<input type="range">`.
 *
 * Deliberately not a Radix component. The range input is already keyboard-navigable, already
 * announces its value to screen readers, and already handles pointer capture and touch — a custom
 * two-div implementation would have to re-earn all of that, and this app has exactly one slider.
 * The styling below is the whole reason a wrapper exists at all: the browser default is out of
 * place next to the rest of the faceplate.
 *
 * `value` is in the SAME units the caller thinks in, not normalised — the "size of a day" control
 * works in whole percent, and converting to a fraction is the caller's job at save time, where the
 * wire format is decided.
 */
export function Slider({
  id,
  value,
  min,
  max,
  step = 1,
  onChange,
  'aria-label': ariaLabel,
  className,
}: {
  id?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (next: number) => void;
  'aria-label'?: string;
  className?: string;
}): React.JSX.Element {
  // Drives the filled portion of the track. Clamped because a value from settings can sit outside
  // the range this particular slider offers, and a negative width paints nothing at all.
  const percent = Math.max(0, Math.min(100, ((value - min) / Math.max(1e-9, max - min)) * 100));

  return (
    <input
      id={id}
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      aria-label={ariaLabel}
      onChange={(event) => onChange(Number(event.target.value))}
      style={{
        // The filled track is a background gradient rather than an extra element, so there is
        // nothing to keep in sync with the thumb's position.
        background: `linear-gradient(to right, var(--signal) 0%, var(--signal) ${String(percent)}%, var(--surface-3) ${String(percent)}%, var(--surface-3) 100%)`,
      }}
      className={cn(
        'h-1 cursor-pointer appearance-none rounded-full outline-none',
        'focus-visible:ring-signal/40 focus-visible:ring-2',
        // WebKit and Firefox each need their own thumb selector; neither inherits the other's.
        '[&::-webkit-slider-thumb]:bg-ink-1 [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full',
        '[&::-moz-range-thumb]:bg-ink-1 [&::-moz-range-thumb]:size-3 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0',
        className,
      )}
    />
  );
}
