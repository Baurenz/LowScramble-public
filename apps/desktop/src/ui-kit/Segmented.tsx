import { cn } from '@/lib/utils';

/**
 * iOS segmented control. The glass thumb glides between segments on the spring — never a fill
 * that blinks on/off. Controlled: pass `value` + `onChange`.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  className,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  className?: string;
}): React.JSX.Element {
  const n = options.length;
  const index = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  return (
    <div role="tablist" className={cn('relative flex rounded-pill border border-border bg-black/25 p-1', className)}>
      <span
        aria-hidden="true"
        className="glass-pill absolute inset-y-1 rounded-pill"
        style={{
          width: `calc(${100 / n}% - 4px)`,
          transform: `translateX(calc(${index} * (100% + 4px)))`,
          transition: 'transform var(--dur-card) var(--ease-spring)',
        }}
      />
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={o.value === value}
          onClick={() => onChange(o.value)}
          className={cn(
            'relative z-10 flex-1 rounded-pill px-3 py-1.5 text-[13px] font-bold transition-colors',
            o.value === value ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
