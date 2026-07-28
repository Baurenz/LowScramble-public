import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/useAppStore';

/**
 * The screen header: what you are looking at, and the actions that belong to it.
 *
 * Global actions live here rather than being repeated per panel, and Refresh is always present
 * because everything on screen is a mirror of another machine's state — asking again is the one
 * thing that is always safe.
 */
export function TopBar({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const refreshing = useAppStore((s) => s.refreshing);

  return (
    <header className="border-line bg-bg/85 sticky top-0 z-10 flex items-center gap-3 border-b px-6 py-3 backdrop-blur">
      <div className="min-w-0 flex-1">
        <h1 className="text-ink text-md leading-tight font-semibold tracking-tight">{title}</h1>
        {subtitle !== undefined ? (
          <p className="text-ink-3 mt-0.5 truncate text-2xs">{subtitle}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {actions}
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label="Refresh from the daemon"
          title="Refresh from the daemon"
          onClick={() => void refresh()}
          disabled={refreshing}
        >
          <RefreshCw className={cn('size-3.5', refreshing ? 'animate-spin' : '')} />
        </Button>
      </div>
    </header>
  );
}
