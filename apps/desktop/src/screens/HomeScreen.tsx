import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonStatus, MachineBackupStatus } from '@lowscramble/ipc';
import { ChevronRight, HardDrive, Laptop, RefreshCw, Server, Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Chip } from '@/components/primitives/Chip';
import { EmptyState } from '@/components/primitives/EmptyState';
import { Led, TONE_TEXT } from '@/components/primitives/Led';
import { Panel, SectionLabel } from '@/components/primitives/Panel';
import { StorageMeter, UploadAllowanceMeter } from '@/components/primitives/Readout';
import { TopBar } from '@/components/shell/TopBar';
import { api } from '@/lib/api';
import { whyUnreachable } from '@/lib/deviceReach';
import {
  deviceVerdict,
  fleetSummary,
  folderSyncCounts,
  healthOf,
  toneRank,
  type DeviceProbe,
  type DeviceVerdict,
  type FleetSummary,
} from '@/lib/fleetHealth';
import { formatBytes, formatCount, formatRelative, joinMeta } from '@/lib/format';
import { newestRestorePointAt } from '@/lib/ipcGuards';
import { useAppStore, type Route } from '@/store/useAppStore';
import { cn } from '@/lib/utils';
import type { DeviceCandidate } from '../../electron/bridge-api';

/**
 * The start page: every device, its restore point, its size and its health, on one screen.
 *
 * Asked for on 2026-11-10 — *"a home screen, so I don't have to be inside a device; I see all my
 * devices, whether they have the restore point, how much volume, the health, and I only click into a
 * device when its health says something is wrong."* It replaces the old **Overview** and **Backups**
 * screens, which were two views of the same data (and the switcher's "Scramble Cloud" row, which
 * was a third way to open the first).
 *
 * ## How it stays honest
 *
 * Each card is an independent, disposable `status` fetch against that device
 * (`api.fetchDeviceStatus`) — it never touches the connection this window is driving, so one offline
 * peer cannot block the rest and nothing here can silently switch what the other screens show.
 * The verdict per device comes from `deviceVerdict`, the same function the switcher uses for its
 * badge, so the two can never disagree. A device that cannot be reached is *unknown*, not red and
 * not green — see the banner wording in `fleetSummary`.
 *
 * Opening a device is the only thing here that changes what the window drives, and it does it the
 * same way the switcher does (`connection.set` + `setActiveDevice`).
 */

const REFRESH_EVERY_MS = 60_000;

interface DeviceEntry {
  device: DeviceCandidate;
  probe: DeviceProbe;
}

/**
 * The last fleet this screen saw, kept across unmounts.
 *
 * `App` unmounts Home for the switching/connect transients, and every remount used to start from
 * nothing — a flash of "Looking for your devices…" and a fresh round of "Checking…" cards for what
 * was, a moment earlier, a fully answered page. A remount now starts from this and refreshes quietly.
 */
let remembered: { entries: DeviceEntry[]; everyDevice: DeviceCandidate[] } | undefined;

export function HomeScreen(): React.JSX.Element {
  const setRoute = useAppStore((s) => s.setRoute);
  const setActiveDevice = useAppStore((s) => s.setActiveDevice);
  const refreshApp = useAppStore((s) => s.refresh);

  const [entries, setEntries] = useState<DeviceEntry[]>(() => remembered?.entries ?? []);
  const [everyDevice, setEveryDevice] = useState<DeviceCandidate[]>(() => remembered?.everyDevice ?? []);
  const [refreshing, setRefreshing] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(() => remembered !== undefined);
  /** The device LIST could not be fetched at all (not one device being down). */
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [switching, setSwitching] = useState<string | undefined>(undefined);
  /** Bumped per load; results of an older load are dropped so a slow device cannot overwrite a newer answer. */
  const generation = useRef(0);

  /**
   * `silent` keeps the cards as they are while the new answers arrive — the once-a-minute refresh
   * must not make the whole page flash "Checking…".
   */
  const load = useCallback(async (silent: boolean): Promise<void> => {
    const mine = ++generation.current;
    const current = (): boolean => mine === generation.current;
    setRefreshing(true);
    try {
      let all: DeviceCandidate[];
      try {
        all = await api.listDevices();
      } catch (error) {
        if (!current()) return;
        // Without this the rejection is unhandled and the page would sit on its first-paint state.
        setListError(error instanceof Error ? error.message : 'Could not list the devices.');
        return;
      }
      if (!current()) return;
      setListError(undefined);
      setEveryDevice(all);
      const devices = all.filter((d) => d.role === 'daemon');

      setEntries((prev) =>
        devices.map((device): DeviceEntry => {
          const old = prev.find((e) => e.device.id === device.id);
          if (silent && old !== undefined) return { device, probe: old.probe };
          return { device, probe: { kind: 'loading' } };
        }),
      );
      setLoadedOnce(true);

      await Promise.all(
        devices.map(async (device) => {
          const set = (probe: DeviceProbe): void => {
            if (!current()) return;
            setEntries((prev) => prev.map((e) => (e.device.id === device.id ? { ...e, probe } : e)));
          };
          if (!device.isThisDevice && !device.hasToken) {
            set({ kind: 'needs-token' });
            return;
          }
          // Tailscale already says it is off: no point waiting out a connect timeout to learn that.
          if (!device.online) {
            set({ kind: 'unreachable', message: 'It is offline on the tailnet.' });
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
          set(
            res.ok && res.data !== undefined
              ? { kind: 'ok', status: res.data }
              : { kind: 'unreachable', message: res.error?.message ?? 'The device did not answer.' },
          );
        }),
      );
    } finally {
      if (current()) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (loadedOnce) remembered = { entries, everyDevice };
  }, [loadedOnce, entries, everyDevice]);

  useEffect(() => {
    // A remount that has something to show refreshes quietly instead of blanking every card.
    void load(remembered !== undefined);
    const timer = setInterval(() => void load(true), REFRESH_EVERY_MS);
    return () => {
      clearInterval(timer);
      // Invalidate whatever is still in flight: its results would land on an unmounted screen.
      generation.current += 1;
    };
  }, [load]);

  const openDevice = async (device: DeviceCandidate, route: Route): Promise<void> => {
    setSwitching(device.id);
    try {
      // Ask first. `connection.set` persists the target before it connects, so opening a daemon that
      // has gone down since the last refresh would strand the window on a dead host — and reopen
      // onto it at every launch. The card's own state can be a minute old; this answer is not.
      if (device.kind !== 'local') {
        const unreachable = await whyUnreachable({
          ...(device.host !== undefined ? { host: device.host } : {}),
          ...(device.port !== undefined ? { port: device.port } : {}),
        });
        if (unreachable !== undefined) {
          toast.error(`${device.hostname} can't be reached — staying on Home.`, { description: unreachable });
          void load(true);
          return;
        }
      }
      const next =
        device.kind === 'local'
          ? await api.connection.set({ mode: 'local' })
          : await api.connection.set({ mode: 'tailscale', host: device.host ?? '', port: device.port ?? 47433 });
      if (next.state === 'connected') {
        setActiveDevice(device);
        await refreshApp();
        setRoute(route);
      } else {
        toast.error(next.lastError ?? `Could not reach ${device.hostname}.`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not switch device.');
    } finally {
      setSwitching(undefined);
    }
  };

  const now = Date.now();
  const cards = entries
    .map((entry) => ({ entry, verdict: deviceVerdict(entry.probe, now) }))
    .sort(
      (a, b) =>
        toneRank(a.verdict.tone) - toneRank(b.verdict.tone) ||
        Number(b.entry.device.isThisDevice) - Number(a.entry.device.isThisDevice) ||
        a.entry.device.hostname.localeCompare(b.entry.device.hostname),
    );
  // Until the device list has arrived there is nothing to summarise — `fleetSummary([])` would say
  // "No devices found" for the several seconds the tailnet lookup takes, on every mount.
  const summary: FleetSummary = loadedOnce
    ? fleetSummary(cards.map((c) => c.verdict))
    : listError !== undefined
      ? {
          tone: 'warn',
          headline: "Couldn't list your devices",
          detail: `${listError} Use the refresh button to try again.`,
          total: 0,
          attention: 0,
          unreachable: 0,
          checking: 0,
          uncovered: 0,
        }
      : {
          tone: 'sync',
          headline: 'Looking for your devices…',
          detail: 'Asking the tailnet which devices run LowScramble.',
          total: 0,
          attention: 0,
          unreachable: 0,
          checking: 1,
          uncovered: 0,
        };

  // The allowance and the storage quota belong to the ACCOUNT, so any device that answered can tell
  // us. Prefer a status carrying the server's own figure over a device's local estimate.
  const accountStatus = useMemo(() => {
    const answered = entries.flatMap((e) => (e.probe.kind === 'ok' ? [e.probe.status] : []));
    return (
      answered.find((s) => s.upload?.source === 'account') ??
      answered.find((s) => s.upload !== undefined) ??
      answered[0]
    );
  }, [entries]);

  const storage = everyDevice.filter((d) => d.role === 'storage');

  return (
    <>
      <TopBar
        title="Home"
        subtitle="Every device at a glance — open one only when it needs a look."
        onRefresh={() => void load(false)}
        refreshing={refreshing}
        refreshLabel="Check every device again"
      />

      <div className="mx-auto max-w-4xl space-y-5 p-6">
        <FleetBanner summary={summary} />

        {accountStatus !== undefined ? <AccountStrip status={accountStatus} /> : null}

        <section className="space-y-2.5">
          <SectionLabel trailing={<span className="text-ink-3 numeric text-2xs">{formatCount(cards.length)}</span>}>
            Devices
          </SectionLabel>

          {cards.length === 0 && loadedOnce ? (
            <Panel>
              <EmptyState
                icon={Server}
                title="No devices found"
                body="Nothing on the tailnet looks like it can run a LowScramble daemon right now."
              />
            </Panel>
          ) : (
            cards.map(({ entry, verdict }) => (
              <DeviceCard
                key={entry.device.id}
                entry={entry}
                verdict={verdict}
                now={now}
                switching={switching === entry.device.id}
                // EVERY card is disabled while any switch is in flight, not just the one clicked —
                // `connection.set` is last-write-wins on which target gets persisted, so two rapid
                // clicks on different cards can leave the window connected to one daemon while the
                // toast and `activeDevice` name the other. `DeviceSwitcher` guards this the same way.
                disabled={switching !== undefined}
                onOpen={() => void openDevice(entry.device, 'dashboard')}
                onRestore={() => void openDevice(entry.device, 'direct')}
                onAddToken={() => setRoute('settings')}
              />
            ))
          )}
        </section>

        {storage.length > 0 ? (
          <section className="space-y-2.5">
            <SectionLabel>Storage</SectionLabel>
            <Panel className="divide-line divide-y">
              {storage.map((d) => (
                <div key={d.id} className="flex items-center gap-3 px-4 py-2.5">
                  <HardDrive className="text-ink-3 size-4 shrink-0" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <p className="text-ink truncate text-xs font-medium">{d.hostname}</p>
                    <p className="text-ink-3 truncate text-2xs">
                      {d.via !== undefined
                        ? `No daemon of its own — ${hostLabel(everyDevice, d.via.host)} reaches it at ${d.via.rootPath}`
                        : 'No daemon of its own — pick a device that reaches it from the device switcher'}
                    </p>
                  </div>
                </div>
              ))}
            </Panel>
            <p className="text-ink-3 text-2xs">
              These hold data for other devices and have no backup of their own to check; a machine
              backup that captures one shows up on the device that runs it.
            </p>
          </section>
        ) : null}
      </div>
    </>
  );
}

// ── pieces ──────────────────────────────────────────────────────────────────────────────────────

function FleetBanner({ summary }: { summary: FleetSummary }): React.JSX.Element {
  const Icon =
    summary.tone === 'ok'
      ? ShieldCheck
      : summary.tone === 'error' || summary.tone === 'warn'
        ? ShieldAlert
        : summary.tone === 'sync'
          ? RefreshCw
          : Shield;
  return (
    <Panel spine={summary.tone} className="flex items-start gap-3 p-4">
      <Icon
        className={cn('mt-0.5 size-5 shrink-0', TONE_TEXT[summary.tone], summary.tone === 'sync' ? 'animate-spin' : '')}
        aria-hidden="true"
      />
      <div className="min-w-0">
        <p className="text-ink text-sm font-medium">{summary.headline}</p>
        <p className="text-ink-3 mt-0.5 text-2xs">{summary.detail}</p>
      </div>
    </Panel>
  );
}

/** The account-wide numbers — what the old "Scramble Cloud" switcher row was trying to be. */
function AccountStrip({ status }: { status: DaemonStatus }): React.JSX.Element {
  return (
    <Panel className="grid gap-5 p-4 sm:grid-cols-2">
      <UploadAllowanceMeter upload={status.upload} />
      <StorageMeter usedBytes={status.account?.usedBytes} quotaBytes={status.account?.quotaBytes} />
    </Panel>
  );
}

function DeviceCard({
  entry,
  verdict,
  now,
  switching,
  disabled,
  onOpen,
  onRestore,
  onAddToken,
}: {
  entry: DeviceEntry;
  verdict: DeviceVerdict;
  now: number;
  /** This card is the one being switched to — drives the label, not the disabled state. */
  switching: boolean;
  /** Any switch is in flight, anywhere on the screen. */
  disabled: boolean;
  onOpen: () => void;
  onRestore: () => void;
  onAddToken: () => void;
}): React.JSX.Element {
  const { device, probe } = entry;
  const status = probe.kind === 'ok' ? probe.status : undefined;
  const machines = status?.machineBackups ?? [];
  const canRestore = machines.some((m) => m.protection !== 'none');
  const folders = status !== undefined ? folderSyncCounts(status) : undefined;
  const Icon = isLaptop(device, status) ? Laptop : Server;
  const checking = probe.kind === 'loading';
  // Nothing to open on a daemon that did not answer: switching to it would only strand the window
  // on a dead host. (The card still says WHY it is grey, which is all there is to see.)
  const cannotOpen = probe.kind === 'unreachable';

  return (
    <Panel spine={verdict.tone} className="p-4">
      <div className="flex items-start gap-3">
        <button
          type="button"
          onClick={probe.kind === 'needs-token' ? onAddToken : onOpen}
          disabled={disabled || cannotOpen}
          className="focus-visible:ring-signal/50 -m-1 flex min-w-0 flex-1 items-start gap-3 rounded-md p-1 text-left outline-none focus-visible:ring-2 disabled:cursor-default disabled:opacity-90"
          title={cannotOpen ? `${device.hostname} did not answer` : `Open ${device.hostname}`}
        >
          <Icon className="text-ink-3 mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-ink truncate text-sm font-medium">{device.hostname}</p>
              {device.isThisDevice ? <Chip tone="neutral">This device</Chip> : null}
            </div>

            <p className="text-ink-2 mt-1 text-2xs">{switching ? 'Opening…' : verdict.detail}</p>

            {machines.length > 0 ? (
              <ul className="mt-2 space-y-1">
                {machines.map((machine) => (
                  <MachineLine key={machine.id} machine={machine} now={now} />
                ))}
              </ul>
            ) : null}

            {folders !== undefined || status !== undefined ? (
              <p className="text-ink-3 numeric mt-2 text-2xs">
                {folders !== undefined && folders.pairs > 0
                  ? `Folder sync: ${formatCount(folders.pairs)} ${folders.pairs === 1 ? 'folder' : 'folders'}`
                  : 'No folder syncs'}
                {folders !== undefined && folders.failed > 0 ? (
                  <span className="text-state-warn"> · {formatCount(folders.failed)} failed</span>
                ) : null}
                {status !== undefined ? ` · daemon v${status.version}` : ''}
              </p>
            ) : null}
          </div>
        </button>

        <div className="flex shrink-0 flex-col items-end gap-2">
          <div className="flex items-center gap-2">
            <Chip tone={verdict.tone}>{verdict.headline}</Chip>
            <Led tone={verdict.tone} pulse={checking} size={9} label={`${device.hostname} — ${verdict.headline}`} />
          </div>
          <div className="flex items-center gap-1.5">
            {canRestore ? (
              <Button
                variant="secondary"
                size="sm"
                className="h-7 text-2xs"
                disabled={disabled}
                onClick={onRestore}
                title={
                  device.isThisDevice
                    ? 'Open this machine to browse its restore points.'
                    : `Switch to ${device.hostname} — a restore runs on the machine that owns the backup, so its passphrase never travels.`
                }
              >
                <ShieldCheck className="mr-1 size-3" aria-hidden="true" />
                Restore…
              </Button>
            ) : null}
            {probe.kind === 'needs-token' ? (
              <Button variant="secondary" size="sm" className="h-7 text-2xs" onClick={onAddToken}>
                Add token
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-2xs"
                disabled={disabled || cannotOpen}
                onClick={onOpen}
                title={cannotOpen ? 'This device did not answer, so there is nothing to open.' : undefined}
              >
                {switching ? 'Opening…' : 'Open'}
                <ChevronRight className="ml-0.5 size-3" aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </Panel>
  );
}

/** One machine backup on a device: when, how many, how big — the three things asked for. */
function MachineLine({ machine, now }: { machine: MachineBackupStatus; now: number }): React.JSX.Element {
  const health = healthOf(machine, now);
  const at = newestRestorePointAt(machine);
  const latest = machine.latestRestorePoint;
  const pct = machine.progress?.percentDone;
  const meta = joinMeta(
    machine.protection === 'none' ? 'no restore point yet' : at !== undefined ? `newest ${formatRelative(at)}` : undefined,
    machine.restorePoints !== undefined
      ? `${formatCount(machine.restorePoints)} restore point${machine.restorePoints === 1 ? '' : 's'}`
      : undefined,
    latest?.sizeBytes !== undefined ? formatBytes(latest.sizeBytes) : undefined,
  );
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs">
      <Led tone={health.tone} size={6} label={`${machine.displayName} — ${health.headline}`} />
      <span className="text-ink-2 truncate font-medium">{machine.displayName}</span>
      <span className="text-ink-3 numeric truncate">{meta}</span>
      {machine.progress !== undefined ? (
        <Chip tone="sync">
          Backing up{pct !== undefined ? ` ${String(Math.round(pct * 100))} %` : ''}
        </Chip>
      ) : null}
      {/*
        Windows only. The tag is stored IN the snapshot, so every restore point a Linux machine took
        before the tagging bug was fixed still carries it — suppressing it here is what stops a Linux
        machine wearing a "cannot rebuild a working system" badge until its old restore points age out.
      */}
      {latest?.vssMissing === true && machine.os === 'windows' ? (
        <Chip
          tone="warn"
          title="Taken without a VSS snapshot, so every file Windows held open is missing. A real backup of everything readable — not a restorable Windows."
        >
          no VSS
        </Chip>
      ) : null}
    </li>
  );
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────

function isLaptop(device: DeviceCandidate, status: DaemonStatus | undefined): boolean {
  const platform = status?.platform ?? device.os;
  if (platform === undefined) return device.isThisDevice;
  return platform === 'win32' || platform === 'windows' || platform === 'darwin' || platform === 'macos';
}

/** Friendly name for a host id (`'local'` or a tailnet IP), falling back to the raw value. */
function hostLabel(devices: DeviceCandidate[], host: string): string {
  if (host === 'local') return 'this device';
  return devices.find((d) => d.host === host)?.hostname ?? host;
}
