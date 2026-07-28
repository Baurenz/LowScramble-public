import type { ButtonHTMLAttributes } from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const button = cva(
  'inline-flex items-center justify-center gap-2 rounded-pill font-semibold transition disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        /** The one accent action. */
        primary: 'bg-signal text-signal-ink shadow-[var(--accent-glow)] hover:opacity-90',
        /** Secondary, still tinted. */
        ghost: 'border border-border bg-signal/10 text-signal-soft hover:bg-signal/20',
        /** Neutral outline — used by verdict-style pills. */
        outline: 'border border-border text-muted-foreground hover:border-border-strong hover:text-foreground',
      },
      size: {
        sm: 'min-h-9 px-3.5 py-2 text-xs',
        md: 'min-h-11 px-4 py-2.5 text-sm',
      },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
);

export function Button({
  variant,
  size,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof button>): React.JSX.Element {
  return <button className={cn(button({ variant, size }), className)} {...rest} />;
}
