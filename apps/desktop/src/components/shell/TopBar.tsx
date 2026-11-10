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
  onRefresh,
  refreshing: refreshingOverride,
  refreshLabel = 'Refresh from the daemon',
}: {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  /**
   * For a screen that is NOT a mirror of the device this window drives (Home reads every device):
   * replaces the default "refresh the active daemon" so there is exactly one refresh button, and it
   * refreshes what the screen shows.
   */
  onRefresh?: () => void;
  refreshing?: boolean;
  refreshLabel?: string;
}): React.JSX.Element {
  const storeRefresh = useAppStore((s) => s.refresh);
  const storeRefreshing = useAppStore((s) => s.refreshing);
  const refresh = onRefresh ?? ((): void => void storeRefresh());
  const refreshing = refreshingOverride ?? storeRefreshing;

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
          aria-label={refreshLabel}
          title={refreshLabel}
          onClick={() => refresh()}
          disabled={refreshing}
        >
          <RefreshCw className={cn('size-3.5', refreshing ? 'animate-spin' : '')} />
        </Button>
      </div>
    </header>
  );
}
