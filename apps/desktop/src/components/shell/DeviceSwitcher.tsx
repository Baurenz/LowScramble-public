import { useCallback, useEffect, useState } from 'react';
import { Check, ChevronsUpDown, Cloud, HardDrive, Laptop, LayoutGrid, Network, Server, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import type { DaemonStatus } from '@lowscramble/ipc';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Led, TONE_TEXT } from '@/components/primitives/Led';
import { VersionTag } from '@/components/primitives/VersionTag';
import { summariseDaemon } from '@/lib/daemonState';
import { healthOf } from '@/screens/BackupsScreen';
import { newestRestorePointAt } from '@/lib/ipcGuards';
import { formatAbsolute, formatRelative } from '@/lib/format';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { aggregate, useAppStore, type Tone } from '@/store/useAppStore';
import type { DeviceCandidate } from '../../../electron/bridge-api';

/** What the switcher independently knows about ONE `role: 'daemon'` device's own daemon. */
interface DeviceHealth {
  status?: DaemonStatus;
  loading: boolean;
}

/**
 * The rail's top block: which machine this window is driving, and a switcher to change it.
 *
 * This is the Synology-Drive mental model made literal — your own machine is the default, and the
 * other devices on your tailnet that run a daemon are one click away. Discovery + connection both
 * live in the main process; this only renders the result and asks it to switch.
 */
export function DeviceSwitcher(): React.JSX.Element {
  const connection = useAppStore((s) => s.connection);
  const status = useAppStore((s) => s.status);
  const progress = useAppStore((s) => s.progress);
  const backupProgress = useAppStore((s) => s.backupProgress);
  const backupSpeedBps = useAppStore((s) => s.backupSpeedBps);
  const refresh = useAppStore((s) => s.refresh);
  const setRoute = useAppStore((s) => s.setRoute);

  const [devices, setDevices] = useState<DeviceCandidate[]>([]);
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  /** The storage device currently being set up, if any — shows the inline binding form. */
  const [binding, setBinding] = useState<DeviceCandidate | undefined>();
  /**
   * Per-daemon health, keyed by device id — the same independent, disposable probe
   * `OverviewScreen`/`BackupsScreen` run, just scoped to this dropdown so the badges are ready by
   * the time a user actually looks at the list rather than only on the dedicated screens.
   */
  const [health, setHealth] = useState<Record<string, DeviceHealth>>({});
  const activeDevice = useAppStore((s) => s.activeDevice);
  const setActiveDevice = useAppStore((s) => s.setActiveDevice);
  const activeDeviceId = activeDevice?.id;

  const totals = aggregate(status, progress, backupProgress, backupSpeedBps);
  const summary = summariseDaemon(connection, status, totals);
  const remote = connection?.info.mode === 'tailscale';
  const activeHost = connection?.info.host;

  const refreshDevices = useCallback(() => {
    void (async () => {
      const found = await api.listDevices();
      setDevices(found);

      // Only `daemon`-role devices have a status of their own to probe — a `storage` device is
      // reached THROUGH one of these, and `account` isn't a host at all (see DeviceRole).
      const daemons = found.filter((d) => d.role === 'daemon');
      setHealth((prev) => {
        const next = { ...prev };
        for (const d of daemons) {
          const existing = prev[d.id]?.status;
          next[d.id] = { loading: true, ...(existing !== undefined ? { status: existing } : {}) };
        }
        return next;
      });
      await Promise.all(
        daemons.map(async (d) => {
          // Same reachability gate as `OverviewScreen`/`BackupsScreen`: a peer with no saved
          // token can't be probed silently, so leave it unresolved rather than guessing offline.
          if (!d.isThisDevice && !d.hasToken) {
            setHealth((prev) => ({ ...prev, [d.id]: { loading: false } }));
            return;
          }
          const res = await api.fetchDeviceStatus(
            d.kind === 'local'
              ? { mode: 'local' }
              : { mode: 'tailscale', ...(d.host !== undefined ? { host: d.host } : {}), ...(d.port !== undefined ? { port: d.port } : {}) },
          );
          setHealth((prev) => ({
            ...prev,
            [d.id]: { loading: false, ...(res.ok && res.data !== undefined ? { status: res.data } : {}) },
          }));
        }),
      );
    })();
  }, []);

  useEffect(() => {
    if (open) refreshDevices();
  }, [open, refreshDevices]);

  /**
   * Which connection actually reaches a device.
   *
   * For a `daemon` device that is itself; for a `storage` device it is the host that mounts it.
   * Every other decision here — is it active, can we switch to it — is expressed in terms of this,
   * which is what lets a storage device behave like any other entry in the list.
   */
  const reachVia = useCallback(
    (d: DeviceCandidate): { host?: string; port?: number } | undefined => {
      // Not reachable by definition — `switchTo` short-circuits this role before it would ever ask.
      if (d.role === 'account') return undefined;
      if (d.role === 'storage') {
        if (d.via === undefined) return undefined;
        return d.via.host === 'local' ? {} : { host: d.via.host, port: d.via.port };
      }
      if (d.kind === 'local' || d.host === undefined) return {};
      return { host: d.host, ...(d.port !== undefined ? { port: d.port } : {}) };
    },
    [],
  );

  const isActive = useCallback(
    (d: DeviceCandidate): boolean => {
      const via = reachVia(d);
      if (via === undefined) return false;
      // A storage device is only "active" when its host is connected AND it is the device the user
      // picked — otherwise driving homeserver directly would light up NasBox too.
      if (d.role === 'storage') return activeDeviceId === d.id;
      if (activeDeviceId !== undefined && activeDeviceId !== d.id) return false;
      return via.host === undefined ? !remote : remote && via.host === activeHost;
    },
    [remote, activeHost, activeDeviceId, reachVia],
  );

  const switchTo = async (d: DeviceCandidate): Promise<void> => {
    // The account isn't a host — there is nothing to dial, so it never touches `connection.set` or
    // `activeDevice`. It just opens the one screen that already reads every reachable daemon's
    // vaults and machine backups side by side.
    if (d.role === 'account') {
      setOpen(false);
      setRoute('overview');
      return;
    }
    // A storage device with no host yet can't be driven — but which daemon reaches it is a FACT
    // about the machines, not a preference, and the daemons can already see it. Look it up instead
    // of making the user do it; the form below is only the fallback for an unusual mount point.
    if (d.role === 'storage' && d.via === undefined) {
      setSwitching(true);
      try {
        const found = await api.autoBindDevice(d.id);
        if (found === null) {
          setBinding(d);
          return;
        }
        setDevices(found.devices);
        toast.success(
          `${d.hostname} found on ${found.binding.host} at ${found.binding.rootPath}`,
          { description: `Contains ${found.sample.join(', ')}` },
        );
        const bound = found.devices.find((x) => x.id === d.id);
        if (bound !== undefined) {
          setSwitching(false);
          await switchTo(bound);
          return;
        }
      } catch {
        setBinding(d);
        return;
      } finally {
        setSwitching(false);
      }
      return;
    }
    setOpen(false);
    if (isActive(d)) return;

    const via = reachVia(d);
    if (via === undefined) return;

    // A tailnet target we have no saved token for can't connect silently — send the user to
    // Settings to enter it once (it is remembered afterwards, so this only happens the first time).
    if (via.host !== undefined && !hostHasToken(devices, via.host)) {
      setRoute('settings');
      toast.info(`Enter the bearer token for ${via.host} once — it's remembered after that.`);
      return;
    }

    setSwitching(true);
    try {
      // `connection.set` already (re)connects in the main process and returns the resulting status;
      // the new connection state also arrives via the pushed connectionState, so the store stays
      // current without a second full connect cycle. Only reload the new daemon's data here.
      const next =
        via.host === undefined
          ? await api.connection.set({ mode: 'local' })
          : await api.connection.set({ mode: 'tailscale', host: via.host, port: via.port ?? 47433 });
      if (next.state === 'connected') {
        setActiveDevice(d);
        toast.success(
          d.role === 'storage'
            ? `Now managing ${d.hostname} via ${hostLabel(devices, d.via?.host)}.`
            : `Now driving ${d.hostname}.`,
        );
        await refresh();
      } else {
        toast.error(next.lastError ?? `Could not reach ${d.hostname}.`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not switch device.');
    } finally {
      setSwitching(false);
    }
  };

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="hover:bg-surface-2/60 border-line block w-full border-b px-4 py-3.5 text-left transition-colors"
        >
          {/*
            The "switch device" hint sits on the eyebrow row rather than on the button, so that the
            native title does not fire over the version below it — a browser shows the nearest
            ancestor's title, which would race the version's own tooltip on exactly the hover the
            user is trying to make.
          */}
          <span
            className="eyebrow flex items-center justify-between"
            title="Switch which device this window manages"
          >
            {activeDevice?.role === 'storage' ? 'Storage device' : remote ? 'Tailnet device' : 'This device'}
            <ChevronsUpDown className="text-ink-3 size-3" aria-hidden="true" />
          </span>
          <span className="mt-1.5 flex items-center gap-2">
            <Led tone={summary.tone} pulse={summary.busy} size={8} label={summary.label} />
            <span className="numeric text-ink truncate text-base font-medium">
              {activeDevice?.hostname ??
                status?.host ??
                (remote ? (activeHost ?? 'unconfigured') : 'this device')}
            </span>
          </span>
          {/*
            The version on this line is the DAEMON's, and the daemon may be on another machine and
            another build than this app — so it is labelled `daemon`, not left as a bare number
            under an app that has a version of its own. Hovering it says which build it is.
          */}
          <span className="text-ink-3 mt-1 flex min-w-0 items-baseline gap-1 text-2xs">
            {activeDevice?.role === 'storage' && activeDevice.via !== undefined ? (
              <span className="min-w-0 truncate">
                via {hostLabel(devices, activeDevice.via.host)} · {activeDevice.via.rootPath}
              </span>
            ) : (
              <>
                {/*
                  `min-w-0` on the shrinkable parts and `shrink-0` on the version: a flex item will
                  not shrink below its content without it, so without these the rail's widest state
                  ("Needs a decision · win32 · daemon v0.3.0") overflows a 228 px column. The
                  version is the one part that must survive whole — a half-printed version number
                  is worse than none, and it is what this whole line exists to state.
                */}
                <span className="min-w-0 truncate">{summary.label}</span>
                {status !== undefined ? (
                  <>
                    <span aria-hidden="true" className="shrink-0">
                      ·
                    </span>
                    <span className="min-w-0 truncate">{status.platform}</span>
                    <span aria-hidden="true" className="shrink-0">
                      ·
                    </span>
                    <VersionTag
                      label="Daemon"
                      lead="daemon"
                      version={status.version}
                      build={status.build}
                      className="shrink-0"
                    />
                  </>
                ) : null}
              </>
            )}
          </span>
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuLabel className="text-2xs">Manage device…</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {devices.length === 0 ? (
          <div className="text-ink-3 px-2 py-1.5 text-2xs">Looking for devices…</div>
        ) : (
          devices.map((d) => (
            <DeviceRow
              key={d.id}
              device={d}
              devices={devices}
              active={isActive(d)}
              health={health[d.id]}
              onPick={() => void switchTo(d)}
              disabled={switching}
            />
          ))
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem className="text-2xs" onSelect={() => setRoute('backups')}>
          <ShieldCheck className="size-3.5" aria-hidden="true" />
          Backups — every machine…
        </DropdownMenuItem>
        <DropdownMenuItem className="text-2xs" onSelect={() => setRoute('overview')}>
          <LayoutGrid className="size-3.5" aria-hidden="true" />
          Overview — every device at once…
        </DropdownMenuItem>
        <DropdownMenuItem className="text-2xs" onSelect={() => setRoute('settings')}>
          <Network className="size-3.5" aria-hidden="true" />
          Connection settings…
        </DropdownMenuItem>
      </DropdownMenuContent>

      {binding !== undefined ? (
        <StorageBindingDialog
          device={binding}
          devices={devices}
          onCancel={() => setBinding(undefined)}
          onSaved={(updated) => {
            setBinding(undefined);
            setDevices(updated);
            const bound = updated.find((d) => d.id === binding.id);
            if (bound !== undefined) void switchTo(bound);
          }}
        />
      ) : null}
    </DropdownMenu>
  );
}

/** Friendly name for a host id (`'local'` or a tailnet IP), falling back to the raw value. */
function hostLabel(devices: DeviceCandidate[], host: string | undefined): string {
  if (host === undefined) return 'unknown';
  if (host === 'local') return 'this device';
  return devices.find((d) => d.host === host)?.hostname ?? host;
}

/** Does the device list say we already hold a token for this tailnet host? */
function hostHasToken(devices: DeviceCandidate[], host: string): boolean {
  return devices.find((d) => d.host === host)?.hasToken ?? false;
}

function DeviceRow({
  device,
  devices,
  active,
  health,
  onPick,
  disabled,
}: {
  device: DeviceCandidate;
  devices: DeviceCandidate[];
  active: boolean;
  /** Only meaningful for `role: 'daemon'` — a storage/account row never has one of its own. */
  health: DeviceHealth | undefined;
  onPick: () => void;
  disabled: boolean;
}): React.JSX.Element {
  const storage = device.role === 'storage';
  const account = device.role === 'account';
  const daemon = device.role === 'daemon';
  const Icon = account ? Cloud : storage ? HardDrive : device.kind === 'local' ? Laptop : Server;
  // Every device is now selectable. A storage device with no host yet opens its setup form rather
  // than connecting — "not configured" is a step, not a dead end, which is the whole point of
  // listing devices rather than daemons.
  const needsSetup = storage && device.via === undefined;

  // Only a `daemon` device has a status of its own to read — a storage device's "health" would
  // really be its host's, which is already its own row right here, and an account isn't a host at
  // all. Showing a badge that quietly means something different per row would be worse than none.
  // Mirrors `OverviewScreen`'s `DeviceCard`: loading is its own tone, a failed/unreachable probe
  // reads `offline` rather than asking `summariseDaemon` to explain a status it never got.
  const loadingHealth = health === undefined || health.loading;
  const daemonSummary =
    daemon && !loadingHealth && health?.status !== undefined
      ? summariseDaemon(
          { state: 'connected', info: { mode: device.kind, hasToken: true, keychainAvailable: true } },
          health.status,
          aggregate(health.status, {}),
        )
      : undefined;
  const daemonTone: Tone | undefined = !daemon
    ? undefined
    : loadingHealth
      ? 'sync'
      : (daemonSummary?.tone ?? 'offline');
  const restore = daemon && health?.status !== undefined ? worstMachineHealth(health.status) : undefined;

  return (
    <DropdownMenuItem
      disabled={disabled}
      onSelect={(e) => {
        e.preventDefault();
        onPick();
      }}
      className="gap-2"
    >
      <Icon className="text-ink-3 size-3.5 shrink-0" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-ink flex items-center gap-1.5 truncate text-xs font-medium">
          {daemonTone !== undefined ? (
            <Led
              tone={daemonTone}
              pulse={loadingHealth || (daemonSummary?.busy ?? false)}
              size={6}
              label={`${device.hostname} — ${daemonSummary?.label ?? (loadingHealth ? 'Checking…' : 'Unreachable')}`}
              className="shrink-0"
            />
          ) : null}
          <span className="truncate">{device.hostname}</span>
          {device.isThisDevice ? <span className="text-ink-3 font-normal">· this device</span> : null}
        </span>
        <span className={cn('truncate text-2xs', needsSetup ? 'text-ink-3' : 'text-ink-2')}>
          {account
            ? 'every vault and machine backup, whichever device holds it'
            : storage
              ? device.via !== undefined
                ? `storage · via ${hostLabel(devices, device.via.host)} · ${device.via.rootPath}`
                : 'storage · tap to choose which device reaches it'
              : device.kind === 'local'
                ? 'Unix socket · no token needed'
                : device.hasToken
                  ? `${device.host} · token saved`
                  : `${device.host} · needs a token`}
        </span>
        {restore !== undefined ? (
          <span className={cn('truncate text-2xs', TONE_TEXT[restore.tone])} title={restore.title}>
            {restore.label}
          </span>
        ) : null}
      </span>
      {active ? <Check className="text-signal size-3.5 shrink-0" aria-hidden="true" /> : null}
    </DropdownMenuItem>
  );
}

/**
 * One line about this daemon's machine backup(s) — the worst of them, since a device switcher row
 * has room for exactly one verdict. Mirrors `healthOf`'s own ordering (nothing-restorable outranks
 * everything) rather than inventing a second opinion about the same data.
 */
function worstMachineHealth(status: DaemonStatus): { tone: Tone; label: string; title: string } | undefined {
  const machines = status.machineBackups;
  if (machines === undefined || machines.length === 0) return undefined;
  const RANK: Record<Tone, number> = { error: 0, warn: 1, offline: 2, sync: 2, ok: 3 };
  const now = Date.now();
  let worst: { tone: Tone; at: string | undefined; since: string | undefined; name: string } | undefined;
  for (const machine of machines) {
    const h = healthOf(machine, now);
    const at = newestRestorePointAt(machine);
    const candidate = { tone: h.tone, at, since: machine.firstSnapshotAt, name: machine.displayName };
    // One line has room for one verdict, so it is the weakest guarantee. Between machines that read
    // the same, that is the one whose newest restore point is OLDEST — otherwise "7 h ago" beside a
    // machine whose newest is 11 h old would promise more than the daemon can back up. A machine
    // whose newest point is unknown ranks as the weakest of its tone.
    const weaker =
      worst === undefined ||
      RANK[candidate.tone] < RANK[worst.tone] ||
      (candidate.tone === worst.tone &&
        (candidate.at === undefined
          ? worst.at !== undefined
          : worst.at !== undefined && Date.parse(candidate.at) < Date.parse(worst.at)));
    if (weaker) worst = candidate;
  }
  if (worst === undefined) return undefined;
  // `firstSnapshotAt` is never offered as the newest point: it dates a machine to its own seed.
  const label =
    worst.at !== undefined
      ? `Restore point ${formatRelative(worst.at)}`
      : worst.since !== undefined
        ? `Recoverable since ${formatRelative(worst.since)}`
        : 'No restore point yet';
  const when = worst.at ?? worst.since;
  return {
    tone: worst.tone,
    label,
    // Name the machine: this daemon may run backups for several (homeserver itself AND the NAS it
    // mounts), and the row's one line is about whichever is weakest.
    title:
      when !== undefined
        ? `${worst.name}: ${formatAbsolute(when)}`
        : `${worst.name}: this machine has never completed a backup.`,
  };
}

/**
 * **Fallback only.** `storageProbe.ts` normally works this out by asking the daemons directly, and
 * this dialog appears solely when no conventional mount point matched — i.e. the storage device is
 * mounted somewhere we could not have guessed. Reaching this screen is the exception, not the flow.
 *
 * Only devices that actually run a daemon are offered as hosts — a NAS cannot be reached through
 * another NAS.
 */
function StorageBindingDialog({
  device,
  devices,
  onCancel,
  onSaved,
}: {
  device: DeviceCandidate;
  devices: DeviceCandidate[];
  onCancel: () => void;
  onSaved: (devices: DeviceCandidate[]) => void;
}): React.JSX.Element {
  const hosts = devices.filter((d) => d.role === 'daemon' && (d.kind === 'local' || d.hasDaemon));
  const [host, setHost] = useState<string>(hosts[0]?.kind === 'local' ? 'local' : (hosts[0]?.host ?? 'local'));
  const [rootPath, setRootPath] = useState('/mnt/nas');
  const [saving, setSaving] = useState(false);

  const save = (): void => {
    void (async () => {
      setSaving(true);
      try {
        const port = devices.find((d) => d.host === host)?.port ?? 47433;
        const updated = await api.bindDevice(device.id, { host, port, rootPath });
        toast.success(`${device.hostname} is now reached via ${hostLabel(devices, host)}.`);
        onSaved(updated);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Could not save that.');
      } finally {
        setSaving(false);
      }
    })();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={onCancel}>
      <div
        className="bg-surface-1 border-line w-[26rem] rounded-lg border p-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-ink text-sm font-medium">Where is {device.hostname} mounted?</h2>
        <p className="text-ink-3 mt-1 text-2xs">
          {device.hostname} can't run a daemon of its own, so another device reaches it and syncs on
          its behalf. We looked in the usual places (<span className="numeric">/mnt/nas</span>,{' '}
          <span className="numeric">/media/…</span>) and didn't find it — tell us once and it's
          remembered.
        </p>

        <label className="text-ink-2 mt-3 block text-2xs">Reached via</label>
        <select
          className="bg-surface-2 border-line text-ink mt-1 w-full rounded border px-2 py-1.5 text-xs"
          value={host}
          onChange={(e) => setHost(e.target.value)}
        >
          {hosts.map((h) => (
            <option key={h.id} value={h.kind === 'local' ? 'local' : (h.host ?? '')}>
              {h.hostname}
              {h.isThisDevice ? ' (this device)' : ''}
            </option>
          ))}
        </select>

        <label className="text-ink-2 mt-3 block text-2xs">Mount path on that device</label>
        <input
          className="bg-surface-2 border-line text-ink numeric mt-1 w-full rounded border px-2 py-1.5 text-xs"
          value={rootPath}
          onChange={(e) => setRootPath(e.target.value)}
          placeholder="/mnt/nas"
        />

        <div className="mt-4 flex justify-end gap-2">
          <Button size="xs" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="xs" disabled={saving || rootPath.trim() === '' || hosts.length === 0} onClick={save}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>
    </div>
  );
}
