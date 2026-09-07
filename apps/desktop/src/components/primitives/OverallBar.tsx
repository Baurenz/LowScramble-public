import type { SyncProgress } from '@lowscramble/ipc';
import { overallStored } from '@/lib/ipcGuards';
import { formatBytes } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * How much of a folder is on the far end **overall** — the second bar.
 *
 * The row's other bar is this RUN: bytes sent since the run started, against bytes it still has to
 * send. That is the only thing rclone reports, because a one-way `sync` keeps no state between runs
 * and skips whatever already matches without counting it. The consequence is that a folder 94 %
 * copied and a folder 0 % copied both open a run at zero — which reads as "it started over", and
 * cost real confusion more than once before this existed.
 *
 * This bar is derived rather than tracked (see `overallStored`): the run itself reveals how much it
 * did *not* need to send, and the daemon supplies the folder's measured size as the denominator. So
 * it needs no durable bookkeeping and cannot drift out of date — but it is only as good as that
 * measurement, which is why it renders **nothing at all** when the source could not be measured.
 * An absent reading is honest; a zero would be a lie about a folder that may be fully backed up.
 */
export function OverallBar({
  live,
  className,
}: {
  live: SyncProgress | undefined;
  className?: string;
}): React.JSX.Element | null {
  if (live === undefined) return null;
  const overall = overallStored(live);
  if (overall === undefined) return null;

  const { storedBytes, totalBytes, percent, approximate } = overall;
  const label = `${approximate ? 'about ' : ''}${formatBytes(storedBytes)} of ${formatBytes(totalBytes)} on the other side`;

  return (
    <div className={cn('mt-1 pl-[19px]', className)}>
      <div className="flex items-center gap-2">
        <div
          className="bg-surface-3 relative h-[3px] min-w-0 flex-1 overflow-hidden rounded-full"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-label="Share of this folder stored on the destination"
        >
          <div
            className="bg-state-ok/70 h-full rounded-full transition-[width] duration-500 ease-out"
            style={{ width: `${String(percent)}%` }}
          />
        </div>
        <span className="numeric text-ink-3 shrink-0 text-2xs" title={label}>
          {approximate ? '~' : ''}
          {percent}% cloned
        </span>
      </div>
    </div>
  );
}
