import { useCallback, useEffect, useState } from 'react';
import type { DaemonStatus, MachineBackupStatus } from '@lowscramble/ipc';
import { HardDriveDownload, Laptop, RefreshCw, ShieldAlert, ShieldCheck, Server } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Chip } from '@/components/primitives/Chip';
import { EmptyState } from '@/components/primitives/EmptyState';
import { Led } from '@/components/primitives/Led';
import { Panel } from '@/components/primitives/Panel';
import { TopBar } from '@/components/shell/TopBar';
import { api } from '@/lib/api';
import { formatBytes, formatCount, formatRelative, joinMeta } from '@/lib/format';
import { newestRestorePointAt } from '@/lib/ipcGuards';
import { useAppStore, type Tone } from '@/store/useAppStore';
import { cn } from '@/lib/utils';
import type { DeviceCandidate } from '../../electron/bridge-api';

/**
 * Every machine's backup, from whichever device you happen to be sitting at.
 *
 * The screen Laurenz asked for on 2026-09-07 — *"a section which shows me, doesn't matter if I'm on
 * my Windows machine or my Linux machine, the most current backup and overview of each device: when
 * was it last, is it healthy, can I do my recovery from it"*.
 *
 * ## Why this screen has to exist, in one sentence
 *
 * It is the only place that can catch the failure the machine-backup docs call the worst kind — *a
 * machine that has silently stopped backing itself up is invisible until the day it is needed*.
 * Found live the day this was built: a machine read `protection: 'none'` with **zero restore points**
 * after weeks of seeding, and nothing anywhere said so, because the window had been left pointed at
 * another device. Hence {@link staleness}: the alarm is on the AGE OF THE NEWEST RESTORE POINT, not
 * on whether the last job reported an error. A scheduler that never fires emits no failure.
 *
 * ## Two rules it inherits, and does not get to soften
 *
 * - **`protection: 'none'` is red and says so in words.** Never a percentage: an interrupted
 *   `restic backup` commits no snapshot however many bytes it uploaded, so "48 % seeded" and
 *   "nothing can be restored" are true at the same moment.
 * - **A `no-vss` snapshot is not a restorable Windows.** Surfaced as its own chip, never averaged
 *   into a green light.
 *
 * Each card is an independent, disposable `status` fetch against that device (`fetchDeviceStatus`),
 * exactly as `OverviewScreen` does it — it never touches the connection this window is driving, so
 * one offline peer cannot block the rest. Restoring, however, needs the daemon that OWNS the
 * machine (its repository passphrase never leaves that device), so "Restore…" switches the window
 * to that device first rather than pretending it can reach into it from here.
 */

/** Past this, a restore point is old enough that something is probably wrong. */
const STALE_AFTER_HOURS = 48;
/** Past this, treat it as broken rather than late. */
const BROKEN_AFTER_HOURS = 24 * 7;

interface MachineRow {
  device: DeviceCandidate;
  machine: MachineBackupStatus;
}

interface DeviceEntry {
  device: DeviceCandidate;
  status: DaemonStatus | undefined;
  errorMessage: string | undefined;
  loading: boolean;
}

/**
 * How a machine reads right now, as one tone and one sentence.
 *
 * Ordered deliberately: "nothing can be restored" outranks everything, because a machine with a
 * running job and no snapshot is still a machine that cannot be recovered.
 */
export function healthOf(
  machine: MachineBackupStatus,
  now: number,
): { tone: Tone; headline: string; detail: string } {
  if (machine.protection === 'none') {
    return {
      tone: 'error',
      headline: 'No restore point',
      detail:
        machine.progress !== undefined
          ? 'Still taking the first one — nothing can be recovered until it completes.'
          : 'This machine cannot be recovered. Nothing has ever finished.',
    };
  }

  // `undefined` means "the status cannot say" — NOT "old". `firstSnapshotAt` used to stand in here,
  // and it is the day the machine FIRST became recoverable: a machine nobody had opened since the
  // daemon started (the daemon only lists a repository on request) read "Backup has stopped" fifteen
  // days after its seed, beside a run that had finished that morning. Staleness is only ever judged
  // from a date that really is the newest restore point's.
  const at = newestRestorePointAt(machine);
  const ageHours = at !== undefined ? (now - Date.parse(at)) / 3_600_000 : undefined;
  if (ageHours !== undefined && ageHours > BROKEN_AFTER_HOURS) {
    return {
      tone: 'error',
      headline: 'Backup has stopped',
      detail: `The newest restore point is ${formatRelative(at)} old. Nothing has run since.`,
    };
  }
  if (ageHours !== undefined && ageHours > STALE_AFTER_HOURS) {
    return {
      tone: 'warn',
      headline: 'Falling behind',
      detail: `Newest restore point ${formatRelative(at)}.`,
    };
  }
  // A FAILED last run is not a "hold" in the everything-is-fine sense the other arms are, even
  // though the daemon models it as one. Folding it into the yellow "Waiting" bucket alongside
  // "paused on purpose" and "waiting for quota" would understate a real failure on the one screen
  // built to surface exactly that — and it would do so most often in the case that matters least
  // obviously: a machine whose last run failed but whose previous snapshot is still fresh.
  if (machine.hold?.kind === 'error') {
    return { tone: 'error', headline: 'Last run failed', detail: machine.hold.message };
  }
  if (machine.hold !== undefined) {
    return { tone: 'warn', headline: 'Waiting', detail: describeHold(machine.hold) };
  }
  return {
    tone: 'ok',
    headline: 'Protected',
    detail:
      at !== undefined
        ? `Newest restore point ${formatRelative(at)}.`
        : `Recoverable since ${formatRelative(machine.firstSnapshotAt)}.`,
  };
}

/**
 * A hold in one sentence.
 *
 * Every arm reads as "nothing is wrong, here is why nothing is happening" except `error`, because
 * that is what a hold IS — the pause switch is meant to be left off for days, and a quota wait
 * resolves itself. Only the last one asks the user to do anything.
 */
function describeHold(hold: NonNullable<MachineBackupStatus['hold']>): string {
  switch (hold.kind) {
    case 'paused':
      return 'Paused on purpose — nothing will run until it is switched back on.';
    case 'waiting-for-quota':
      return hold.cause === 'budget-spent'
        ? "This machine's share of today's upload allowance is spent. It continues when the window resets."
        : "The account's daily upload allowance is nearly gone. It continues when the window resets.";
    case 'quota-unreadable':
    case 'error':
      return hold.message;
  }
}

export function BackupsScreen(): React.JSX.Element {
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

  const openDeviceForRestore = async (device: DeviceCandidate): Promise<void> => {
    setSwitching(device.id);
    try {
      const next =
        device.kind === 'local'
          ? await api.connection.set({ mode: 'local' })
          : await api.connection.set({
              mode: 'tailscale',
              host: device.host ?? '',
              port: device.port ?? 47433,
            });
      if (next.state === 'connected') {
        setActiveDevice(device);
        await refreshApp();
        // "My machines" is where a machine's own panel — and its restore controls — live.
        setRoute('direct');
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
  const rows: MachineRow[] = entries.flatMap((entry) =>
    (entry.status?.machineBackups ?? []).map((machine) => ({ device: entry.device, machine })),
  );
  const unreachable = entries.filter((e) => !e.loading && e.status === undefined);
  const atRisk = rows.filter((r) => healthOf(r.machine, now).tone === 'error').length;

  return (
    <>
      <TopBar
        title="Backups"
        subtitle="Every machine's restore points, from whichever device you're sitting at."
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
        {atRisk > 0 ? (
          <Panel spine="error" className="flex items-start gap-3 p-4">
            <ShieldAlert className="text-state-error mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-ink text-sm font-medium">
                {formatCount(atRisk)} {atRisk === 1 ? 'machine cannot be recovered' : 'machines cannot be recovered'}
              </p>
              <p className="text-ink-3 mt-0.5 text-2xs">
                A machine with no usable restore point is not backed up, however many bytes have been
                uploaded — restic commits nothing until a run finishes.
              </p>
            </div>
          </Panel>
        ) : null}

        {rows.length === 0 && !loadingList ? (
          <Panel>
            <EmptyState
              icon={HardDriveDownload}
              title="No machine backups found"
              body={
                unreachable.length > 0
                  ? 'None of the devices this window can reach has a machine backup configured — and some could not be reached at all.'
                  : 'No device on the tailnet has a machine backup configured yet.'
              }
            />
          </Panel>
        ) : (
          rows.map((row) => (
            <MachineCard
              key={`${row.device.id}:${row.machine.id}`}
              row={row}
              now={now}
              switching={switching === row.device.id}
              disabled={switching !== undefined}
              onRestore={() => void openDeviceForRestore(row.device)}
            />
          ))
        )}

        {unreachable.length > 0 ? (
          <Panel className="p-4">
            <p className="text-ink-2 text-2xs font-medium">Could not be checked</p>
            <ul className="mt-1 space-y-0.5">
              {unreachable.map((entry) => (
                <li key={entry.device.id} className="text-ink-3 text-2xs">
                  {entry.device.hostname} — {entry.errorMessage ?? 'Unreachable'}
                </li>
              ))}
            </ul>
            <p className="text-ink-3 mt-2 text-2xs">
              A device that cannot be reached is not necessarily a device that is not backing itself
              up — but nothing here can confirm that it is.
            </p>
          </Panel>
        ) : null}
      </div>
    </>
  );
}

function MachineCard({
  row,
  now,
  switching,
  disabled,
  onRestore,
}: {
  row: MachineRow;
  now: number;
  switching: boolean;
  disabled: boolean;
  onRestore: () => void;
}): React.JSX.Element {
  const { device, machine } = row;
  const health = healthOf(machine, now);
  const Icon = device.kind === 'local' ? Laptop : Server;
  const latest = machine.latestRestorePoint;
  const restoring = machine.restore;

  return (
    <Panel spine={health.tone} className="p-4">
      <div className="flex items-start gap-3">
        <Icon className="text-ink-3 mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-ink truncate text-sm font-medium">{machine.displayName}</p>
            <Chip tone={health.tone}>{health.headline}</Chip>
            {device.isThisDevice ? <Chip tone="neutral">This device</Chip> : null}
            {/*
              Windows only. The tag is stored IN the snapshot, so every restore point a Linux machine took
              before the tagging bug was fixed still carries it — suppressing it here is what stops
              a Linux machine wearing a "cannot rebuild a working system" badge for the next two
              weeks until its old restore points age out.
            */}
            {latest?.vssMissing === true && machine.os === 'windows' ? (
              <Chip
                tone="warn"
                title="Taken without a VSS snapshot, so every file Windows held open is missing. A real backup of everything readable — not a restorable Windows."
              >
                no VSS
              </Chip>
            ) : null}
          </div>

          <p className="text-ink-2 mt-1 text-2xs">{health.detail}</p>

          <p className="text-ink-3 numeric mt-1 text-2xs">
            {joinMeta(
              `on ${device.hostname}`,
              machine.restorePoints !== undefined
                ? `${formatCount(machine.restorePoints)} restore point${machine.restorePoints === 1 ? '' : 's'}`
                : undefined,
              latest?.sizeBytes !== undefined ? formatBytes(latest.sizeBytes) : undefined,
              machine.lastRun?.errors !== undefined && machine.lastRun.errors > 0
                ? `${formatCount(machine.lastRun.errors)} unreadable`
                : undefined,
            )}
          </p>

          {restoring !== undefined ? (
            <p className="text-signal numeric mt-1 text-2xs">
              {restoring.dryRun === true ? 'Checking a restore' : 'Restoring'} —{' '}
              {formatBytes(restoring.bytesDone)}
              {restoring.totalBytes !== undefined ? ` of ${formatBytes(restoring.totalBytes)}` : ''}
            </p>
          ) : null}

          {machine.lastRestore !== undefined && restoring === undefined ? (
            <p className="text-ink-3 mt-1 text-2xs">
              Last restore {formatRelative(machine.lastRestore.finishedAt)} — {machine.lastRestore.message}
            </p>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Led tone={restoring !== undefined ? 'sync' : health.tone} pulse={restoring !== undefined} size={9} />
          <Button
            variant="secondary"
            size="sm"
            className="h-7 text-2xs"
            disabled={disabled || machine.protection === 'none'}
            onClick={onRestore}
            title={
              machine.protection === 'none'
                ? 'There is nothing to restore from yet.'
                : device.isThisDevice
                  ? 'Open this machine to browse its restore points.'
                  : `Switch to ${device.hostname} — a restore runs on the machine that owns the backup, so its passphrase never travels.`
            }
          >
            {switching ? (
              'Opening…'
            ) : (
              <>
                <ShieldCheck className="mr-1 size-3" aria-hidden="true" />
                Restore…
              </>
            )}
          </Button>
        </div>
      </div>
    </Panel>
  );
}
