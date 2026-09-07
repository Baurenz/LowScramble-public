import { useCallback, useEffect, useState } from 'react';
import type { DaemonStatus } from '@lowscramble/ipc';
import { Laptop, RefreshCw, Server } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Chip } from '@/components/primitives/Chip';
import { EmptyState } from '@/components/primitives/EmptyState';
import { Led } from '@/components/primitives/Led';
import { Panel } from '@/components/primitives/Panel';
import { TopBar } from '@/components/shell/TopBar';
import { api } from '@/lib/api';
import { summariseDaemon } from '@/lib/daemonState';
import { formatCount } from '@/lib/format';
import { aggregate, useAppStore } from '@/store/useAppStore';
import { cn } from '@/lib/utils';
import type { DeviceCandidate } from '../../electron/bridge-api';

interface DeviceEntry {
  device: DeviceCandidate;
  status: DaemonStatus | undefined;
  errorMessage: string | undefined;
  loading: boolean;
}

/**
 * Every daemon this window could drive, at a glance — the screen Laurenz asked for after the
 * device switcher's dropdown turned out to only ever show ONE device at a time: "why do I have to
 * click into every device myself" (2026-08-24).
 *
 * Each card is a genuinely independent, disposable `status` fetch (`api.fetchDeviceStatus` →
 * `DaemonBridge.fetchStatusFor`) — it never touches the connection this window is actually
 * driving. That is what makes it safe to fire one per device in parallel: a slow or offline peer
 * cannot block the others, and none of them can accidentally switch what the rest of the app is
 * looking at. Clicking a card is the only thing that does that, via the same `connection.set` +
 * `setActiveDevice` the device switcher itself uses.
 *
 * Storage-role devices (a NAS with no daemon of its own) are left out on purpose: there is no
 * `status()` to fetch for something that cannot run one — they already have a home in the device
 * switcher and on "My machines", which is where "reached via which host" actually matters.
 */
export function OverviewScreen(): React.JSX.Element {
  const setRoute = useAppStore((s) => s.setRoute);
  const setActiveDevice = useAppStore((s) => s.setActiveDevice);
  const refreshApp = useAppStore((s) => s.refresh);

  const [entries, setEntries] = useState<DeviceEntry[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [switching, setSwitching] = useState<string | undefined>(undefined);

  const load = useCallback(() => {
    setLoadingList(true);
    void (async () => {
      const devices = (await api.listDevices()).filter((d) => d.role === 'daemon');
      setEntries(devices.map((device) => ({ device, status: undefined, errorMessage: undefined, loading: true })));
      setLoadingList(false);

      await Promise.all(
        devices.map(async (device) => {
          const reachable = device.isThisDevice || device.hasToken;
          if (!reachable) {
            setEntries((prev) =>
              prev.map((e) =>
                e.device.id === device.id
                  ? { ...e, loading: false, errorMessage: 'Needs a token — see Settings' }
                  : e,
              ),
            );
            return;
          }
          const res = await api.fetchDeviceStatus(
            device.kind === 'local'
              ? { mode: 'local' }
              : {
                  mode: 'tailscale',
                  ...(device.host !== undefined ? { host: device.host } : {}),
                  ...(device.port !== undefined ? { port: device.port } : {}),
                },
          );
          setEntries((prev) =>
            prev.map((e) =>
              e.device.id === device.id
                ? res.ok && res.data !== undefined
                  ? { ...e, loading: false, status: res.data, errorMessage: undefined }
                  : { ...e, loading: false, errorMessage: res.error?.message ?? 'Unreachable' }
                : e,
            ),
          );
        }),
      );
    })();
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const openDevice = async (device: DeviceCandidate): Promise<void> => {
    setSwitching(device.id);
    try {
      const via = device.kind === 'local' ? {} : { host: device.host, port: device.port };
      const next =
        via.host === undefined
          ? await api.connection.set({ mode: 'local' })
          : await api.connection.set({ mode: 'tailscale', host: via.host, port: via.port ?? 47433 });
      if (next.state === 'connected') {
        setActiveDevice(device);
        await refreshApp();
        setRoute('dashboard');
      } else {
        toast.error(next.lastError ?? `Could not reach ${device.hostname}.`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not switch device.');
    } finally {
      setSwitching(undefined);
    }
  };

  return (
    <>
      <TopBar
        title="Overview"
        subtitle="Every daemon this window can drive, at a glance — click one to open it."
        actions={
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label="Refresh every device"
            title="Refresh every device"
            onClick={load}
            disabled={loadingList}
          >
            <RefreshCw className={cn('size-3.5', loadingList ? 'animate-spin' : '')} />
          </Button>
        }
      />
      <div className="mx-auto max-w-3xl space-y-3 p-6">
        {entries.length === 0 && !loadingList ? (
          <Panel>
            <EmptyState
              icon={Server}
              title="No devices found"
              body="Nothing on the tailnet looks like it can run a LowScramble daemon right now."
            />
          </Panel>
        ) : (
          entries.map((entry) => (
            <DeviceCard
              key={entry.device.id}
              entry={entry}
              switching={switching === entry.device.id}
              // EVERY card is disabled while any switch is in flight, not just the one clicked —
              // `connection.set` is last-write-wins on which target gets persisted, so two rapid
              // clicks on different cards can leave the window connected to one daemon while the
              // toast and `activeDevice` name the other. `DeviceSwitcher` guards this the same way.
              disabled={switching !== undefined}
              onOpen={() => void openDevice(entry.device)}
            />
          ))
        )}
      </div>
    </>
  );
}

function DeviceCard({
  entry,
  switching,
  disabled,
  onOpen,
}: {
  entry: DeviceEntry;
  /** This card is the one being switched to — drives the label, not the disabled state. */
  switching: boolean;
  /** Any switch is in flight, anywhere on the screen. */
  disabled: boolean;
  onOpen: () => void;
}): React.JSX.Element {
  const { device, status, errorMessage, loading } = entry;
  const totals = status !== undefined ? aggregate(status, {}) : undefined;
  const summary =
    status !== undefined
      ? summariseDaemon({ state: 'connected', info: { mode: device.kind, hasToken: true, keychainAvailable: true } }, status, totals ?? { activeJobs: 0, errored: 0, conflicts: 0 })
      : undefined;
  const Icon = device.kind === 'local' ? Laptop : Server;

  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={disabled}
      className="hover:bg-surface-2/60 border-line bg-surface-1 flex w-full items-center gap-3 rounded-lg border p-4 text-left transition-colors disabled:opacity-60"
    >
      <Icon className="text-ink-3 size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="text-ink truncate text-sm font-medium">{device.hostname}</p>
          {device.isThisDevice ? <Chip tone="neutral">This device</Chip> : null}
        </div>
        <p className="text-ink-3 mt-0.5 truncate text-2xs">
          {switching
            ? 'Opening…'
            : loading
              ? 'Checking…'
              : summary !== undefined
                ? summary.detail
                : (errorMessage ?? 'Unreachable')}
        </p>
        {status !== undefined ? (
          <p className="text-ink-3 numeric mt-1 text-2xs">
            {formatCount(status.vaults.length)} {status.vaults.length === 1 ? 'vault' : 'vaults'}
            {status.machineBackups !== undefined && status.machineBackups.length > 0
              ? ` · ${formatCount(status.machineBackups.length)} ${status.machineBackups.length === 1 ? 'machine backup' : 'machine backups'}`
              : ''}
            {status.issues.length > 0 ? ` · ${formatCount(status.issues.length)} issue${status.issues.length === 1 ? '' : 's'}` : ''}
          </p>
        ) : null}
      </div>
      <Led
        tone={loading ? 'sync' : (summary?.tone ?? 'offline')}
        pulse={loading || (summary?.busy ?? false)}
        size={9}
      />
    </button>
  );
}
