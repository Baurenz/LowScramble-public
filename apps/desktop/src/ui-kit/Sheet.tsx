import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * iOS bottom sheet: springs up from the bottom edge, grabber on top, dimmed + blurred backdrop.
 * Backdrop click or Esc closes. Use for confirms, add-folder, and other modal flows.
 */
export function Sheet({
  open,
  onClose,
  title,
  children,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  children: ReactNode;
  className?: string;
}): React.JSX.Element | null {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center" role="dialog" aria-modal="true">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-[2px]" onClick={onClose} aria-hidden="true" />
      <div
        className={cn(
          'glass relative z-10 w-full max-w-lg rounded-b-none rounded-t-[var(--radius)] p-4',
          'motion-safe:animate-[sheetIn_var(--dur-pop)_var(--ease-spring)]',
          className,
        )}
      >
        <div className="mx-auto mb-3 h-1.5 w-9 rounded-pill bg-white/30" />
        {title !== undefined ? <div className="mb-2 text-sm font-bold">{title}</div> : null}
        {children}
      </div>
    </div>,
    document.body,
  );
}
