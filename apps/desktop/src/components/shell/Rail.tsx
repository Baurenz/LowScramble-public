import { Activity, GitCompareArrows, HardDrive, LayoutGrid, Settings2 } from 'lucide-react';
import { StorageMeter, UploadAllowanceMeter } from '@/components/primitives/Readout';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { DeviceSwitcher } from '@/components/shell/DeviceSwitcher';
import { cn } from '@/lib/utils';
import { aggregate, useAppStore, type Route } from '@/store/useAppStore';

/**
 * The left rail — a recessed faceplate.
 *
 * Its top block is not a logo: it is the **machine you are currently driving**. That matters more
 * here than in most apps, because the daemon may be on a different computer entirely, and every
 * destructive action on the screens to the right applies to *that* machine's disks. So the rail
 * states it permanently: LED, hostname in mono, platform, and how we are reaching it.
 */

const NAV: { route: Route; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { route: 'dashboard', label: 'Dashboard', icon: LayoutGrid },
  { route: 'direct', label: 'My machines', icon: HardDrive },
  { route: 'conflicts', label: 'Conflicts', icon: GitCompareArrows },
  { route: 'activity', label: 'Activity', icon: Activity },
  { route: 'settings', label: 'Settings', icon: Settings2 },
];

export function Rail(): React.JSX.Element {
  const route = useAppStore((s) => s.route);
  const setRoute = useAppStore((s) => s.setRoute);
  const status = useAppStore((s) => s.status);
  const progress = useAppStore((s) => s.progress);
  const backupProgress = useAppStore((s) => s.backupProgress);
  const backupSpeedBps = useAppStore((s) => s.backupSpeedBps);
  const paused = useAppStore((s) => s.paused);
  const setPaused = useAppStore((s) => s.setPaused);

  const totals = aggregate(status, progress, backupProgress, backupSpeedBps);

  return (
    <nav
      aria-label="Primary"
      className="bg-rail border-line flex w-[228px] shrink-0 flex-col border-r"
    >
      {/* ── the machine you are driving (and a switcher for the others) ──── */}
      <DeviceSwitcher />

      {/* ── navigation ──────────────────────────────────────────────────── */}
      <ul className="flex-1 space-y-0.5 p-2">
        {NAV.map(({ route: target, label, icon: Icon }) => {
          const active = route === target;
          const badge = target === 'conflicts' && totals.conflicts > 0 ? totals.conflicts : undefined;
          return (
            <li key={target}>
              <button
                type="button"
                onClick={() => setRoute(target)}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'relative flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs transition-colors',
                  active ? 'bg-surface-2 text-ink font-medium' : 'text-ink-2 hover:bg-surface-2/60 hover:text-ink',
                )}
              >
                {/* The selected item is marked by the accent, never by a filled pill. */}
                <span
                  aria-hidden="true"
                  className={cn(
                    'bg-signal absolute top-1/2 left-0 h-3.5 w-[2px] -translate-y-1/2 rounded-full transition-opacity',
                    active ? 'opacity-100' : 'opacity-0',
                  )}
                />
                <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="flex-1 text-left">{label}</span>
                {badge !== undefined ? (
                  <span className="bg-state-error/15 text-state-error numeric rounded-sm px-1.5 py-px text-2xs font-semibold">
                    {badge}
                  </span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>

      {/* ── footer: capacity + the one global latch ─────────────────────── */}
      <div className="border-line space-y-3 border-t px-4 py-3.5">
        <UploadAllowanceMeter upload={status?.upload} />
        <StorageMeter usedBytes={status?.account?.usedBytes} quotaBytes={status?.account?.quotaBytes} />
        <div className="border-line flex items-center justify-between gap-2 border-t pt-3">
          <Label htmlFor="rail-pause" className="text-ink-2 cursor-pointer text-xs">
            Pause all syncing
          </Label>
          <Switch
            id="rail-pause"
            checked={paused}
            onCheckedChange={(next) => void setPaused(next)}
            aria-label="Pause all syncing on this device"
          />
        </div>
        {paused ? (
          <p className="text-state-warn text-2xs">
            Paused on this device. Scheduled and manual runs are held until you resume.
          </p>
        ) : null}
      </div>
    </nav>
  );
}
