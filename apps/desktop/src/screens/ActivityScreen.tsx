import { useMemo, useState } from 'react';
import { ScrollText } from 'lucide-react';
import { EmptyState } from '@/components/primitives/EmptyState';
import { Led } from '@/components/primitives/Led';
import { Panel } from '@/components/primitives/Panel';
import { TopBar } from '@/components/shell/TopBar';
import { formatAbsolute, formatClock } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useAppStore, type Tone } from '@/store/useAppStore';

/**
 * The daemon's rolling log, newest first — `activity.list` on open, then live `activity` events.
 *
 * Log lines are the one place in this app where wall-clock time beats "4 min ago": when you are
 * reading a failure you are correlating it with something else. So each row leads with a clock
 * time in mono, and the full timestamp is in the tooltip.
 */

const LEVEL_TONE: Record<'info' | 'warn' | 'error', Tone> = {
  info: 'offline',
  warn: 'warn',
  error: 'error',
};

const LEVELS = ['all', 'info', 'warn', 'error'] as const;
type LevelFilter = (typeof LEVELS)[number];

export function ActivityScreen(): React.JSX.Element {
  const activity = useAppStore((s) => s.activity);
  const status = useAppStore((s) => s.status);
  const [level, setLevel] = useState<LevelFilter>('all');
  const [vaultFilter, setVaultFilter] = useState<string>('all');

  const vaults = status?.vaults ?? [];

  const visible = useMemo(
    () =>
      activity.filter(
        (entry) =>
          (level === 'all' || entry.level === level) &&
          (vaultFilter === 'all' || entry.vaultId === vaultFilter),
      ),
    [activity, level, vaultFilter],
  );

  const vaultName = (vaultId: string | undefined): string | undefined =>
    vaultId === undefined ? undefined : (vaults.find((v) => v.id === vaultId)?.name ?? vaultId);

  return (
    <>
      <TopBar
        title="Activity"
        subtitle={`${activity.length} recent ${activity.length === 1 ? 'entry' : 'entries'} from ${status?.host ?? 'the daemon'}`}
      />

      <div className="space-y-3 p-6">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1">
            {LEVELS.map((option) => (
              <Filter key={option} active={level === option} onClick={() => setLevel(option)}>
                {option === 'all' ? 'All levels' : option}
              </Filter>
            ))}
          </div>
          {vaults.length > 0 ? (
            <div className="flex items-center gap-1">
              <span aria-hidden="true" className="bg-line mx-1 h-4 w-px" />
              <Filter active={vaultFilter === 'all'} onClick={() => setVaultFilter('all')}>
                All vaults
              </Filter>
              {vaults.map((vault) => (
                <Filter
                  key={vault.id}
                  active={vaultFilter === vault.id}
                  onClick={() => setVaultFilter(vault.id)}
                >
                  {vault.name}
                </Filter>
              ))}
            </div>
          ) : null}
        </div>

        <Panel>
          {visible.length === 0 ? (
            <EmptyState
              icon={ScrollText}
              title={activity.length === 0 ? 'Nothing logged yet' : 'Nothing matches these filters'}
              body={
                activity.length === 0
                  ? 'Runs, bridge restarts and errors appear here as they happen.'
                  : 'Widen the level or vault filter to see more.'
              }
            />
          ) : (
            <ul className="divide-line divide-y">
              {visible.map((entry) => {
                const vault = vaultName(entry.vaultId);
                return (
                  <li key={entry.id} className="hover:bg-surface-2/40 flex gap-3 px-4 py-1.5 transition-colors">
                    <span
                      className="numeric text-ink-3 shrink-0 pt-px text-2xs"
                      title={formatAbsolute(entry.at)}
                    >
                      {formatClock(entry.at)}
                    </span>
                    <Led tone={LEVEL_TONE[entry.level]} size={5} label={entry.level} className="mt-[5px]" />
                    <span
                      className={cn(
                        'selectable min-w-0 flex-1 text-xs break-words',
                        entry.level === 'error'
                          ? 'text-state-error'
                          : entry.level === 'warn'
                            ? 'text-state-warn'
                            : 'text-ink-2',
                      )}
                    >
                      {entry.message}
                    </span>
                    {vault !== undefined ? (
                      <span className="text-ink-3 shrink-0 text-2xs">{vault}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      </div>
    </>
  );
}

function Filter({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'rounded-sm border px-2 py-1 text-2xs capitalize transition-colors',
        active ? 'border-signal/50 bg-signal-wash text-signal' : 'border-line text-ink-2 hover:bg-surface-2',
      )}
    >
      {children}
    </button>
  );
}
