import type { Tone } from '@/store/useAppStore';
import { cn } from '@/lib/utils';

/**
 * The status LED — the app's smallest and most repeated instrument.
 *
 * It appears in the rail (the daemon), on every vault, and on every folder row, always meaning the
 * same five things, and always in the same five colours the tray icon uses. Colour is never the
 * only carrier: every LED ships an accessible label, and every row that has one also states its
 * state in words.
 */

export const TONE_TEXT: Record<Tone, string> = {
  ok: 'text-state-ok',
  sync: 'text-state-sync',
  warn: 'text-state-warn',
  error: 'text-state-error',
  offline: 'text-state-offline',
};

export const TONE_BG: Record<Tone, string> = {
  ok: 'bg-state-ok',
  sync: 'bg-state-sync',
  warn: 'bg-state-warn',
  error: 'bg-state-error',
  offline: 'bg-state-offline',
};

const DEFAULT_LABEL: Record<Tone, string> = {
  ok: 'Up to date',
  sync: 'Working',
  warn: 'Needs attention',
  error: 'Error',
  offline: 'Inactive',
};

export function Led({
  tone,
  pulse = false,
  size = 7,
  label,
  className,
}: {
  tone: Tone;
  /** Breathes while the machine is actually doing something. Stilled by `prefers-reduced-motion`. */
  pulse?: boolean;
  size?: number;
  label?: string;
  className?: string;
}): React.JSX.Element {
  return (
    <span
      role="img"
      aria-label={label ?? DEFAULT_LABEL[tone]}
      className={cn('relative inline-flex shrink-0 items-center justify-center', TONE_TEXT[tone], className)}
      style={{ width: size, height: size }}
    >
      <span
        className="size-full rounded-full bg-current"
        style={pulse ? { animation: 'ls-led-breathe 1.9s ease-in-out infinite' } : undefined}
      />
    </span>
  );
}
