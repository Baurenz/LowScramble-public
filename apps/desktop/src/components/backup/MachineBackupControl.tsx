import { useCallback, useEffect, useState } from 'react';
import type {
  BackupRetention,
  MachineBackupProgressInfo,
  MachineBackupStatus,
  MachineBackupStopReason,
  MachineOs,
  RestorePointInfo,
} from '@lowscramble/ipc';
import { proofLine } from '@/lib/proofLine';
import { machineIsRecoverable } from '@/lib/ipcGuards';
import { newestGoodPoint } from '@/lib/restorePoints';
import { RestoreDialog } from '@/components/backup/RestoreDialog';
import { ChevronRight, Clock, HardDriveDownload, History, Loader2, Play, Square, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Chip } from '@/components/primitives/Chip';
import { ErrorNotice } from '@/components/primitives/ErrorNotice';
import { Led } from '@/components/primitives/Led';
import { PathText } from '@/components/primitives/PathText';
import { api } from '@/lib/api';
import { describeError, errorLine, type DescribedError } from '@/lib/errors';
import {
  formatAbsolute,
  formatBytes,
  formatCount,
  formatEta,
  formatRate,
  formatRelative,
  formatWhen,
  joinMeta,
  percentOf,
} from '@/lib/format';
import { cn } from '@/lib/utils';
import { isActiveBackupPhase, machineTone, useAppStore } from '@/store/useAppStore';
import { useMeteredDialog } from '@/store/useMeteredDialog';

/**
 * One machine's restore points: a single line that expands into the days you can go back to.
 *
 * The collapsed line is what Laurenz asked for — *"a small control showing status + the newest
 * restore point's date"* — and it is the only thing on screen that may answer "am I safe". So it
 * carries exactly ONE reading, and that reading is never a percentage:
 *
 * - **`protection: 'none'` is red and says so in words.** An interrupted `restic backup` commits no
 *   snapshot however many bytes it uploaded, so "48 % seeded" and "nothing can be restored" are both
 *   true at the same moment. Showing the percentage as the status would make an unrecoverable
 *   machine look half-safe, which is the exact failure this feature exists to prevent.
 * - **Seed progress is shown separately, labelled an estimate, and only in the expanded panel.** It
 *   counts what restic has read off the machine and stored, against the machine's scanned size —
 *   two figures in the same unit, neither of them the bytes that actually left the machine, because
 *   dedup and compression sit in between and nothing knows that total until the first snapshot
 *   lands. See {@link SeedProgress} for why it is not the upload figure.
 *
 * Everything that outlives a run — did it fail, is it held, can anything be restored — is read from
 * {@link MachineBackupStatus}, never from the live frame: that frame is deleted the moment the run
 * settles and the whole map is wiped on reconnect, so a fact taken from it would silently vanish.
 *
 * The restore-point list is fetched on expand rather than arriving with `status()`: listing a restic
 * repository is a round-trip over the single-core bridge (ADR-0011), and `status()` is polled.
 */

export function MachineBackupControl({
  machine,
  defaultOpen = false,
  onRemove,
}: {
  machine: MachineBackupStatus;
  defaultOpen?: boolean;
  onRemove: (machine: MachineBackupStatus) => void;
}): React.JSX.Element {
  const paused = useAppStore((s) => s.paused);
  // Running-or-queued frames only: a settled run is absent from this map, the same way a settled
  // job is `undefined` from `engine.jobFor()`. How the last run ENDED comes from `machine`.
  const live = useAppStore((s) => s.backupProgress[machine.id]);
  const override = useAppStore((s) => s.machineOverrides[machine.id]);
  const markMachineQueued = useAppStore((s) => s.markMachineQueued);
  const clearMachineQueued = useAppStore((s) => s.clearMachineQueued);
  const markMachineEnabled = useAppStore((s) => s.markMachineEnabled);
  const refresh = useAppStore((s) => s.refresh);
  const setRoute = useAppStore((s) => s.setRoute);

  const [open, setOpen] = useState(defaultOpen);
  const [pending, setPending] = useState(false);
  const [points, setPoints] = useState<RestorePointInfo[] | undefined>(undefined);
  const [pointsError, setPointsError] = useState<DescribedError | undefined>(undefined);
  const [loadingPoints, setLoadingPoints] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);

  const enabled = override?.enabled ?? machine.enabled;
  const queued = override?.queued === true;
  const running = queued || isActiveBackupPhase(live?.phase);
  const tone = machineTone({ ...machine, enabled }, live, queued);
  const recoverable = machineIsRecoverable(machine);

  const loadPoints = useCallback(async (): Promise<void> => {
    setLoadingPoints(true);
    setPointsError(undefined);
    try {
      const res = await api.machineRestorePoints(machine.id);
      if (res.ok && res.data !== undefined) setPoints(res.data.restorePoints);
      else setPointsError(describeError(res.error));
    } finally {
      setLoadingPoints(false);
    }
  }, [machine.id]);

  // Only ever on expand, and only once per open — see the module note about the single-core bridge.
  useEffect(() => {
    if (!open || points !== undefined || loadingPoints || pointsError !== undefined) return;
    void loadPoints();
  }, [open, points, loadingPoints, pointsError, loadPoints]);

  const act = async (
    label: string,
    call: () => Promise<{ ok: boolean; error?: { code: string; message: string } }>,
  ): Promise<boolean> => {
    setPending(true);
    try {
      const res = await call();
      if (!res.ok) toast.error(errorLine(res.error));
      else if (label !== '') toast.success(label);
      return res.ok;
    } finally {
      setPending(false);
    }
  };

  const backUpNow = async (): Promise<void> => {
    markMachineQueued(machine.id);
    // A refusal is an ordinary answer here — the allowance may be spent, unreadable, or another
    // machine may hold the one restic slot. Take the anticipation straight back rather than
    // pulsing "Starting…" for the fifteen seconds the override would otherwise live.
    if (!(await act('', () => api.machineBackupNow(machine.id)))) clearMachineQueued(machine.id);
  };

  const setEnabled = async (next: boolean): Promise<void> => {
    markMachineEnabled(machine.id, next);
    await act(
      next
        ? 'Backups resumed — this machine continues from what is already uploaded.'
        : 'Backups paused. Nothing already uploaded is lost.',
      () => api.machineBackupUpdate(machine.id, { enabled: next }),
    );
    await refresh();
  };

  return (
    <div className="border-line border-t">
      <button
        type="button"
        onClick={() => setOpen((was) => !was)}
        aria-expanded={open}
        className="hover:bg-surface-2/45 flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors"
      >
        <Led tone={tone} pulse={running} />
        <span className="text-ink shrink-0 text-xs font-medium">Restore points</span>
        {/* Red for the two things the line can say that are not calm — nothing can be restored,
            and the last attempt failed. Driven off the same `hold` the LED is, so a red LED beside
            grey words is not a state this control can reach. */}
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-2xs',
            recoverable && machine.hold?.kind !== 'error' ? 'text-ink-3' : 'text-state-error',
          )}
        >
          {headlineFor(machine, live, queued)}
        </span>
        {machine.hold?.kind === 'paused' || !enabled ? <Chip tone="offline">Paused</Chip> : null}
        <ChevronRight
          className={cn('text-ink-3 size-3.5 shrink-0 transition-transform', open ? 'rotate-90' : '')}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <div className="border-line space-y-4 border-t px-4 py-3.5">
          {/* ── the one reading ─────────────────────────────────────────── */}
          <div className="space-y-1">
            <p
              className={cn(
                'text-xs font-medium',
                recoverable ? 'text-state-ok' : 'text-state-error',
              )}
            >
              {recoverable ? recoverableLine(machine, points) : 'No restore point yet — this machine cannot be recovered'}
            </p>
            <p className="text-ink-3 text-2xs leading-relaxed">
              {recoverable
                ? // A mounted executor (the NAS, run by homeserver) is the one case where "this machine"
                  // is genuinely ambiguous — is it the reference install's files, or the NAS's? Say whose files these
                  // are and who merely runs the job, right here, rather than only in the "Run by" fact
                  // further down: found live 2026-09-08, this exact ambiguity read as "homeserver backed
                  // up onto the NAS" from the header alone.
                  `A restore point is a complete, dated copy of ${machine.executor.kind === 'mounted' ? machine.displayName : 'this machine'}. Restoring one puts every file back exactly as it was on that day.${machine.executor.kind === 'mounted' ? ` These are ${machine.displayName}'s own files — ${machine.executedBy} only runs the backup because ${machine.displayName} can't; nothing of ${machine.executedBy}'s is stored here.` : ''}`
                : 'restic writes nothing you can restore until a run finishes. Everything already uploaded is kept and counts towards the first one — but until it completes, there is nothing to go back to.'}
            </p>
          </div>

          <SeedProgress machine={machine} />
          <HoldNotice machine={machine} />
          <LiveRun machineId={machine.id} live={live} queued={queued} />
          {!running ? <LastRun machine={machine} /> : null}

          {/* ── which days you can go back to ───────────────────────────── */}
          <section className="space-y-1.5">
            <div className="flex items-center gap-2">
              <History className="text-ink-3 size-3" aria-hidden="true" />
              <span className="eyebrow">Days you can go back to</span>
            </div>

            {loadingPoints ? (
              <p className="text-ink-3 flex items-center gap-1.5 text-2xs">
                <Loader2 className="size-3 animate-spin" /> Reading the repository…
              </p>
            ) : pointsError !== undefined ? (
              <ErrorNotice
                error={pointsError}
                action={
                  // A dead Scramble session is not fixed by asking again: the login screen is on the
                  // Dashboard (this page is exempt from the login gate in App.tsx), so go there.
                  pointsError.remedy.kind === 'signin' ? (
                    <Button size="xs" variant="secondary" onClick={() => setRoute('dashboard')}>
                      Sign in
                    </Button>
                  ) : (
                    <Button size="xs" variant="secondary" onClick={() => void loadPoints()}>
                      Try again
                    </Button>
                  )
                }
              />
            ) : points !== undefined && points.length > 0 ? (
              <ul className="divide-line border-line divide-y rounded-md border">
                {points.map((point) => (
                  <RestorePointRow key={point.id} point={point} os={machine.os} />
                ))}
              </ul>
            ) : (
              <p className="text-ink-3 text-2xs leading-relaxed">
                {recoverable
                  ? 'The repository reported no snapshots. Refresh, or check the daemon’s log — a machine that has a first restore point should list at least one.'
                  : 'Nothing yet. The first entry appears the moment a run finishes.'}
              </p>
            )}

            {/* The repository is the truth; `protection` is this device's persisted record of it.
                They can genuinely disagree — a repo seeded by another tool, or by this machine
                before it was added here, holds snapshots no run of ours ever recorded. Say that
                plainly rather than silently trusting whichever source is more flattering. */}
            {!recoverable && newestGoodPoint(points ?? []) !== undefined ? (
              <p className="border-state-warn/30 bg-state-warn/8 text-ink-2 rounded-md border p-2.5 text-2xs leading-relaxed">
                The repository already holds these, but this device has no record of a completed run —
                they were made before this machine was added here, or by another tool. The list is the
                truth; the reading above catches up once a run finishes here.
              </p>
            ) : null}

            <RestoreTestLine machine={machine} />

            <p className="text-ink-3 text-2xs leading-relaxed">
              Kept: {retentionSentence(machine.retention)}. Older ones are dropped automatically, and
              the two-week end rolls forward — it always means two weeks before today.
            </p>

            {/*
              A FAILED retention pass, stated plainly. This is the one failure mode the rest of this
              panel cannot show: `restic forget` runs after the snapshot is already committed, so the
              card above says "Protected" and means it, while the policy that decides which days are
              reachable may not have run in weeks. Found live 2026-09-07 — a stale repository lock had
              failed every pass on one machine for fourteen days, logged as a warning and surfaced
              nowhere. Deliberately not red and not a hold: nothing is broken, nothing is lost, and
              the only consequence is MORE restore points than the policy asks for.
            */}
            {machine.lastRetention !== undefined && !machine.lastRetention.ok ? (
              <p className="text-state-warn text-2xs leading-relaxed">
                The retention policy has not run since {formatRelative(machine.lastRetention.at)} —{' '}
                {machine.lastRetention.message} You may have more restore points than the list above
                promises, never fewer.
              </p>
            ) : null}
          </section>

          {/* ── actions ─────────────────────────────────────────────────── */}
          <div className="border-line flex flex-wrap items-center gap-2 border-t pt-3">
            {running ? (
              <Button
                size="xs"
                variant="secondary"
                disabled={pending}
                onClick={() => void act('Run stopped.', () => api.machineBackupCancel(machine.id))}
                title="Stop this run. Everything already uploaded is kept."
              >
                <Square className="size-3" /> Stop
              </Button>
            ) : (
              <Button
                size="xs"
                disabled={pending || paused || !enabled}
                onClick={() => void backUpNow()}
                title={
                  paused
                    ? 'Syncing is paused on this device'
                    : !enabled
                      ? 'Backups are paused for this machine'
                      : 'Start a run now'
                }
              >
                {pending ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
                Back up now
              </Button>
            )}

            {/*
              Reading the backup back out. Disabled — with the reason in the tooltip — while
              `protection` is `none`, because an interrupted run commits no snapshot however many
              bytes it uploaded, so there would be nothing on the other side of the dialog.
            */}
            <Button
              size="xs"
              variant="secondary"
              disabled={!machineIsRecoverable(machine)}
              onClick={() => setRestoreOpen(true)}
              title={
                machineIsRecoverable(machine)
                  ? 'Browse this machine’s restore points and bring files back'
                  : 'Nothing can be restored yet — no run has completed'
              }
            >
              <HardDriveDownload className="size-3" /> Restore…
            </Button>

            <div className="ml-auto flex items-center gap-2">
              <Label htmlFor={`backup-enabled-${machine.id}`} className="text-ink-2 cursor-pointer text-2xs">
                Back up automatically
              </Label>
              <Switch
                id={`backup-enabled-${machine.id}`}
                size="sm"
                checked={enabled}
                disabled={pending}
                onCheckedChange={(next) => void setEnabled(next)}
                aria-label={`Back up ${machine.displayName} automatically`}
              />
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Stop backing up ${machine.displayName}`}
                title="Stop backing this machine up (the restore points already in the cloud are kept)"
                onClick={() => onRemove(machine)}
              >
                <Trash2 className="size-3" />
              </Button>
            </div>
          </div>

          <RestoreDialog machine={machine} open={restoreOpen} onOpenChange={setRestoreOpen} />

          <p className="text-ink-3 text-2xs leading-relaxed">
            Turning the switch off <strong className="text-ink-2 font-medium">pauses</strong>, it does
            not start over: a stopped run keeps everything it uploaded, and the next one picks up from
            there. Safe to leave off for a week on mobile data.
          </p>

          <MachineFacts machine={machine} />
        </div>
      ) : null}
    </div>
  );
}

// ── the collapsed line ───────────────────────────────────────────────────────

function headlineFor(
  machine: MachineBackupStatus,
  live: MachineBackupProgressInfo | undefined,
  queued: boolean,
): string {
  if (queued) return 'Starting…';
  if (live !== undefined && isActiveBackupPhase(live.phase)) {
    return joinMeta(
      PHASE_LABEL[live.phase],
      live.totalBytes === undefined
        ? formatBytes(live.bytesDone)
        : `${formatBytes(live.bytesDone)} of ${formatBytes(live.totalBytes)} walked`,
      formatEta(live.etaSeconds),
    );
  }
  // Ahead of every calmer phrasing, the failure line included: this is the fact the control exists
  // to state, and it stays true whatever the last run did.
  if (!machineIsRecoverable(machine)) {
    return 'No restore point yet — this machine cannot be recovered';
  }
  /*
   * Read from the hold, not from a progress frame. A settled run leaves the progress map, and the
   * map is wiped on reconnect, so a headline sourced from it would quietly revert to "Newest today
   * 03:12" beside a red LED. `machineTone` reads the same `hold`, which is what makes the words and
   * the colour incapable of disagreeing.
   */
  if (machine.hold?.kind === 'error') {
    return `Last run failed ${formatRelative(machine.hold.since)} — nothing already uploaded is lost`;
  }

  const latest = machine.latestRestorePoint;
  return joinMeta(
    // `firstSnapshotAt` is the fallback, never a stand-in for the newest one: it is when this machine
    // first became recoverable, so calling it "newest" would date a nightly chain to its own seed.
    latest !== undefined
      ? `Newest ${dayLabel(latest.at)}`
      : `Recoverable since ${formatRelative(machine.firstSnapshotAt)}`,
    machine.restorePoints !== undefined
      ? `${formatCount(machine.restorePoints)} ${machine.restorePoints === 1 ? 'restore point' : 'restore points'}`
      : undefined,
    // Windows only. VSS is a Windows facility, so the tag means nothing on Linux or macOS —
    // and it is stored INSIDE the snapshot, so restore points taken before the tagging bug was
    // fixed still carry it. Gating on the machine's own OS is what stops a Linux box being
    // labelled as missing system files it never had.
    latest?.vssMissing === true && machine.os === 'windows' ? 'system files missing' : undefined,
  );
}

/**
 * "Last restore point 4 h ago", once we actually know which one that is.
 *
 * The list we just fetched is the authority (newest first); `latestRestorePoint` is the daemon's
 * cached echo of it. `firstSnapshotAt` is the last resort and gets different wording, because it
 * says when this machine first became recoverable — dating a two-week-old chain to its own seed
 * would understate every night since.
 */
function recoverableLine(
  machine: MachineBackupStatus,
  points: RestorePointInfo[] | undefined,
): string {
  const newest = newestGoodPoint(points ?? []) ?? machine.latestRestorePoint;
  return newest !== undefined
    ? `Last restore point ${formatRelative(newest.at)}`
    : `Recoverable since ${formatRelative(machine.firstSnapshotAt)}`;
}

const PHASE_LABEL: Record<MachineBackupProgressInfo['phase'], string> = {
  queued: 'Queued',
  scanning: 'Scanning this machine',
  uploading: 'Uploading',
  done: 'Finished',
  stopped: 'Stopped',
  error: 'Run failed',
};

// ── the expanded panel's parts ───────────────────────────────────────────────

/**
 * Seed progress — deliberately never the headline, and deliberately not an upload figure.
 *
 * **Both numbers are estimates and both say so on screen**, not in a tooltip:
 *
 * - The denominator is the machine's size as restic's scan last reported it. It is revised every
 *   run and is only truly known once the first snapshot lands.
 * - The numerator is how much of the machine is already stored, in the SAME unit — source bytes
 *   walked. It is not `seed.uploadedBytes`: that one is exact but comes from restic's final
 *   summary, which an interrupted run never prints, so on a seed that is braked every night it
 *   reads 0 B for a fortnight. Rendering the one number Laurenz asked for ("~215 GB of ~450 GB")
 *   as a flat zero for two weeks is the dishonesty this panel exists to avoid; showing the walk
 *   instead is a real, moving measurement, because everything walked before a stop is in the
 *   repository. It is shown as "captured", never as "uploaded" — far fewer bytes than this leave
 *   the machine once dedup and compression have had them.
 */
function SeedProgress({ machine }: { machine: MachineBackupStatus }): React.JSX.Element | null {
  const seed = machine.seed;
  if (seed === undefined) return null;
  const percent = percentOf(seed.capturedBytes, seed.estimatedTotalBytes);

  return (
    <section className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="eyebrow">First copy — estimate</span>
        <span className="numeric text-ink-3 text-2xs">
          {percent === undefined ? '' : `~${String(percent)}%`}
        </span>
      </div>
      {percent !== undefined ? (
        <div
          className="bg-surface-3 h-1 w-full overflow-hidden rounded-full"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-label="First copy captured, estimated"
        >
          <div className="bg-signal h-full rounded-full" style={{ width: `${String(percent)}%` }} />
        </div>
      ) : null}
      <p className="numeric text-ink-2 text-2xs">
        {seed.capturedBytes === undefined
          ? 'Nothing captured yet'
          : `~${formatBytes(seed.capturedBytes)}${
              seed.estimatedTotalBytes !== undefined
                ? ` of ~${formatBytes(seed.estimatedTotalBytes)}`
                : ''
            } of this machine captured`}
        {seed.estimatedTotalBytes === undefined ? ' · total not measured yet' : ''}
        {seed.daysNeeded !== undefined
          ? ` · about ${formatCount(seed.daysNeeded)} more ${seed.daysNeeded === 1 ? 'day' : 'days'} of allowance`
          : ''}
      </p>
      {/* The exact figure, when it exists at all — kept separate from the estimate above rather
          than averaged into it. It only moves when a run reaches restic's summary, so a paced seed
          can sit at nothing here for days while the estimate climbs. */}
      {seed.uploadedBytes > 0 ? (
        <p className="numeric text-ink-3 text-2xs">
          Runs that ran to the end reported {formatBytes(seed.uploadedBytes)} actually written to the
          cloud — the only exact figure here, and it stands still while a run is paced.
        </p>
      ) : null}
      <p className="text-ink-3 text-2xs leading-relaxed">
        Both numbers are estimates: this is what restic has read off this machine and stored, and far
        fewer bytes than that actually leave it. It is also{' '}
        <strong className="text-ink-2 font-medium">not</strong> how protected this machine is; that
        stays “no restore point” until a run finishes.
      </p>
    </section>
  );
}

function HoldNotice({ machine }: { machine: MachineBackupStatus }): React.JSX.Element | null {
  const hold = machine.hold;
  if (hold === undefined) return null;

  // Only `error` is a fault. The other three are the app doing exactly what it was told, so they
  // are amber notes rather than red alarms — the same distinction `PairHold` draws.
  if (hold.kind === 'error') {
    return (
      <p className="border-state-error/30 bg-state-error/8 text-state-error rounded-md border p-2.5 text-2xs leading-relaxed">
        <span className="font-semibold">Last attempt failed</span> {formatRelative(hold.since)} —{' '}
        <span className="selectable numeric break-words">{hold.message}</span>
      </p>
    );
  }

  if (hold.kind === 'metered') return <MeteredHoldNote hold={hold} />;

  const text =
    hold.kind === 'paused'
      ? 'Paused. No run is started until you turn it back on; everything already uploaded stays.'
      : hold.kind === 'waiting-for-quota'
        ? `${
            hold.cause === 'reserve-reached'
              ? 'Stopped to leave the account’s daily upload allowance for everything else.'
              : 'This machine has spent its share of today’s upload allowance.'
          } Resumes on its own ${formatWhen(hold.until)} — nobody has to do anything.`
        : // No "Refused to run:" prefix of our own — the daemon writes this hold in two situations
          // and only it knows which: a run that was never started, and one that was stopped after
          // the figure went dark mid-flight. Its sentence says which; ours adds only the why.
          `${hold.message} Without Scramble’s own allowance figure there is no brake, and an unbraked run walks into the daily-quota refusal that would take the folder syncs down with it.`;

  return (
    <p className="border-state-warn/30 bg-state-warn/8 text-ink-2 rounded-md border p-2.5 text-2xs leading-relaxed">
      {text}
    </p>
  );
}

function MeteredHoldNote({
  hold,
}: {
  hold: Extract<NonNullable<MachineBackupStatus['hold']>, { kind: 'metered' }>;
}): React.JSX.Element {
  const show = useMeteredDialog((s) => s.show);
  return (
    <div className="border-state-warn/30 bg-state-warn/8 text-ink-2 flex items-center gap-3 rounded-md border p-2.5 text-2xs leading-relaxed">
      <p className="min-w-0 flex-1">
        {hold.network !== undefined ? `“${hold.network}” is a metered connection, so ` : 'This is a metered connection, so '}
        nothing is uploaded. Backups continue by themselves on an unlimited one.
        {hold.needsDecision ? ' No unlimited connection has been seen for two days.' : ''}
      </p>
      <Button className="min-h-11 shrink-0" variant={hold.needsDecision ? 'default' : 'outline'} onClick={show}>
        {hold.needsDecision ? 'Decide' : 'Options'}
      </Button>
    </div>
  );
}

/**
 * Tooltip text for an "N unreadable" chip: the sample of paths restic actually reported, or a
 * plain "no path recorded" note for a run from before this sample existed. `errors` (the count) is
 * always the true total; `unreadable` is capped (`UNREADABLE_SAMPLE_LIMIT` in core) so a pathological
 * run's tooltip can't grow unbounded — the count and the list can legitimately disagree in size.
 */
function unreadableTooltip(errors: number, unreadable: string[] | undefined): string {
  if (unreadable === undefined || unreadable.length === 0) {
    return `${formatCount(errors)} file(s) could not be read (no path recorded for this run).`;
  }
  const shown = unreadable.join('\n');
  return unreadable.length < errors
    ? `${shown}\n… and ${formatCount(errors - unreadable.length)} more`
    : shown;
}

/** The "N unreadable" chip itself — same tooltip shape for the live and the settled case. */
function UnreadableChip({
  errors,
  unreadable,
  label,
}: {
  errors: number;
  unreadable: string[] | undefined;
  label: string;
}): React.JSX.Element {
  return (
    <span className="cursor-help underline decoration-dotted" title={unreadableTooltip(errors, unreadable)}>
      {label}
    </span>
  );
}

function LiveRun({
  machineId,
  live,
  queued,
}: {
  machineId: string;
  live: MachineBackupProgressInfo | undefined;
  queued: boolean;
}): React.JSX.Element | null {
  // Restic reports no rate of its own (only cumulative bytesDone/totalBytes) — this is the same
  // bytes-done-over-time rate the Dashboard's combined throughput tile already derives, just read
  // per-machine instead of summed. No new backend plumbing; see useAppStore.ts's backupSpeedFor.
  const speedBps = useAppStore((s) => s.backupSpeedBps[machineId]);

  if (queued && live === undefined) {
    return <p className="text-signal text-2xs">Queued — waiting for the daemon to pick it up.</p>;
  }
  if (live === undefined || !isActiveBackupPhase(live.phase)) return null;

  const percent =
    live.percentDone !== undefined
      ? Math.max(0, Math.min(100, Math.round(live.percentDone * 100)))
      : percentOf(live.bytesDone, live.totalBytes);

  return (
    <section className="space-y-1.5">
      <p className="text-ink-2 text-2xs">
        {joinMeta(
          PHASE_LABEL[live.phase],
          live.totalFiles !== undefined
            ? `${formatCount(live.filesDone)}/${formatCount(live.totalFiles)} files`
            : `${formatCount(live.filesDone)} files`,
          live.totalBytes === undefined
            ? formatBytes(live.bytesDone)
            : `${formatBytes(live.bytesDone)} of ${formatBytes(live.totalBytes)}`,
          speedBps !== undefined ? formatRate(speedBps) : undefined,
          formatEta(live.etaSeconds),
        )}
        {live.errors > 0 ? (
          <>
            {' · '}
            <UnreadableChip
              errors={live.errors}
              unreadable={live.unreadable}
              label={`${formatCount(live.errors)} unreadable`}
            />
          </>
        ) : null}
      </p>
      <div
        className="bg-surface-3 relative h-1 w-full overflow-hidden rounded-full"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent !== undefined ? { 'aria-valuenow': percent } : {})}
        aria-label="Backup run progress"
      >
        {percent === undefined ? (
          <span
            className="bg-signal absolute inset-y-0 left-0 w-1/4 rounded-full"
            style={{ animation: 'ls-sweep 1.6s ease-in-out infinite' }}
          />
        ) : (
          <div
            className="bg-signal h-full rounded-full transition-[width] duration-300 ease-out"
            style={{ width: `${String(percent)}%` }}
          />
        )}
      </div>
      {live.currentFile !== undefined && live.currentFile !== '' ? (
        <p className="numeric text-ink-3 truncate text-2xs" title={live.currentFile}>
          {live.currentFile}
        </p>
      ) : null}
      <p className="text-ink-3 text-2xs leading-relaxed">
        These are the bytes restic has read from this machine, not the bytes sent — deduplication and
        compression sit between the two, so far less than this leaves the machine.
      </p>
    </section>
  );
}

function LastRun({ machine }: { machine: MachineBackupStatus }): React.JSX.Element | null {
  const run = machine.lastRun;
  if (run === undefined) return null;

  // A run that ended early on purpose is not a failure, and must not be painted as one — the same
  // distinction `DirectFolderRow` draws for a cancelled direct sync.
  if (run.stopped !== undefined) {
    return (
      <p className="text-ink-3 text-2xs" title={formatAbsolute(run.finishedAt ?? run.startedAt)}>
        {joinMeta(
          `${STOP_LABEL[run.stopped]} ${formatRelative(run.finishedAt ?? run.startedAt)}`,
          run.uploadedBytes !== undefined ? `${formatBytes(run.uploadedBytes)} uploaded first` : undefined,
          'nothing already uploaded is lost',
        )}
      </p>
    );
  }

  return (
    <p
      className={cn('text-2xs', run.ok ? 'text-ink-3' : 'text-state-error')}
      title={formatAbsolute(run.finishedAt ?? run.startedAt)}
    >
      {joinMeta(
        run.ok ? `Finished ${formatRelative(run.finishedAt ?? run.startedAt)}` : `Failed ${formatRelative(run.finishedAt ?? run.startedAt)}`,
        run.uploadedBytes !== undefined ? `${formatBytes(run.uploadedBytes)} uploaded` : undefined,
        run.ok ? undefined : run.message,
      )}
      {run.skippedMounts !== undefined && run.skippedMounts.length > 0 ? (
        <span className="text-state-warn">
          {' · '}
          {`${run.skippedMounts.join(', ')} not mounted: not in this restore point`}
        </span>
      ) : null}
      {run.incomplete === true ? (
        <>
          {' · '}
          <UnreadableChip
            errors={run.errors}
            unreadable={run.unreadable}
            // States the FACT (a count, with the paths in the tooltip) and never a cause. The old
            // label asserted "Windows had them open", which was wrong twice: it is rendered for
            // every machine, so a Linux box's own restore points announced a Windows explanation
            // (the same defect `classifyResticExit` took an `os` parameter to fix in core, left
            // unfixed here); and on Windows itself the cause is usually NOT an open file —
            // verified live 2026-09-21, every remaining path on an elevated VSS run was a 0-byte
            // app-execution-alias reparse point, and before that they were plain ACL denials.
            // Telling someone their files are "held open" when they are not is what turns a
            // healthy snapshot into a scare.
            label={`${formatCount(run.errors)} files could not be read`}
          />
        </>
      ) : null}
    </p>
  );
}

const STOP_LABEL: Record<MachineBackupStopReason, string> = {
  user: 'Stopped by you',
  'quota-brake': 'Stopped at the upload allowance',
  paused: 'Stopped when you paused it',
  shutdown: 'Stopped when the daemon shut down',
};

function RestorePointRow({
  point,
  os,
}: {
  point: RestorePointInfo;
  /** The OWNING machine's OS — the chip below is meaningless off Windows. */
  os: MachineOs;
}): React.JSX.Element {
  return (
    <li className="flex items-center gap-3 px-3 py-1.5">
      <Clock className="text-ink-3 size-3 shrink-0" aria-hidden="true" />
      <span className="text-ink min-w-0 flex-1 truncate text-xs" title={formatAbsolute(point.at)}>
        {dayLabel(point.at)}
      </span>
      <span className="numeric text-ink-3 shrink-0 text-2xs">
        {joinMeta(
          point.sizeBytes !== undefined ? formatBytes(point.sizeBytes) : undefined,
          point.filesProcessed !== undefined ? `${formatCount(point.filesProcessed)} files` : undefined,
        )}
      </span>
      {/* Never averaged away into "complete-ish": a VSS-less snapshot is a real backup of everything
          readable and NOT a restorable Windows, and only this chip says so a year later. */}
      {point.damaged === true ? (
        <Chip
          tone="warn"
          title="Windows dropped the shadow copy while this backup was running, so files are missing from it. It does not count as a good restore point."
        >
          Files missing
        </Chip>
      ) : null}
      {point.vssMissing && os === 'windows' ? (
        <Chip
          tone="warn"
          title="Taken without a Windows shadow copy, so files Windows held open — the registry among them — are missing. Everything readable is here; this is not a restorable Windows."
        >
          System files missing
        </Chip>
      ) : null}
      <span className="numeric text-ink-3 shrink-0 text-2xs" title={`Snapshot ${point.id}`}>
        {point.shortId}
      </span>
    </li>
  );
}

function MachineFacts({ machine }: { machine: MachineBackupStatus }): React.JSX.Element {
  return (
    <dl className="border-line space-y-1 border-t pt-3">
      <Fact label="What is captured">
        {machine.sourcePaths.map((path) => (
          <PathText key={path} path={path} max={34} className="text-ink-2 block text-2xs" />
        ))}
      </Fact>
      <Fact label="Stored at">
        {/* A path INSIDE the Scramble remote (`machine-backups/<slug>`), not a folder on any disk
            here — so never offered as clickable; opening it could only ever fail. */}
        <PathText path={machine.repoPath} max={34} local={false} className="text-ink-2 text-2xs" />
      </Fact>
      {machine.executor.kind === 'mounted' ? (
        <Fact label="Run by">
          <span className="text-ink-2 text-2xs">
            {machine.executedBy} — the restore points belong to {machine.executor.snapshotHost}, read
            from <span className="numeric">{machine.executor.mountPath}</span>
          </span>
        </Fact>
      ) : (
        <Fact label="Run by">
          <span className="text-ink-2 text-2xs">{machine.executedBy} — this machine backs itself up</span>
        </Fact>
      )}
      {/* Both figures are printed with `formatBytes`, not the decimal `formatQuotaBytes` the
          allowance meter uses: these two are *this app's own* binary settings, and rendering them
          in the vendor's decimal GB would show "73 GB" for the 68 GiB budget Laurenz actually set. */}
      <Fact label="Stops when">
        <span className="text-ink-2 text-2xs">
          the account has {formatBytes(machine.reserveBytes)} of its daily upload allowance left, or
          after {formatBytes(machine.dailyBudgetBytes)} today
        </span>
      </Fact>
      {machine.nextRunAt !== undefined ? (
        <Fact label="Next run">
          <span className="text-ink-2 text-2xs">{formatWhen(machine.nextRunAt)}</span>
        </Fact>
      ) : null}
    </dl>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex items-start justify-between gap-4">
      <dt className="text-ink-3 shrink-0 text-2xs">{label}</dt>
      <dd className="selectable min-w-0 text-right">{children}</dd>
    </div>
  );
}

// ── wording ──────────────────────────────────────────────────────────────────

/** `Today 03:12`, `Yesterday 02:58`, `2 days ago`, then a real date. The user asked for days. */
export function dayLabel(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const when = new Date(ms);
  const time = when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

  const startOfDay = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(new Date()) - startOfDay(when)) / 86_400_000);

  if (days <= 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  if (days < 7) return `${String(days)} days ago · ${time}`;
  return `${when.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} · ${time}`;
}

/**
 * Laurenz's own list, rendered from the policy rather than hard-coded: *"two weeks ago, one week
 * ago… today, yesterday, and two days ago."* → `--keep-daily 3 --keep-weekly 2`.
 */
function retentionSentence(retention: BackupRetention): string {
  const parts: string[] = [];
  for (let i = 0; i < retention.keepDaily; i += 1) {
    parts.push(i === 0 ? 'today' : i === 1 ? 'yesterday' : `${String(i)} days ago`);
  }
  for (let week = 1; week <= retention.keepWeekly; week += 1) {
    parts.push(week === 1 ? 'about a week ago' : `about ${String(week)} weeks ago`);
  }
  return parts.length === 0 ? 'nothing — this policy would delete every restore point' : parts.join(', ');
}

/** Whether this machine's restore points were ever TESTED — see `lib/proofLine.ts` for the rules. */
function RestoreTestLine({ machine }: { machine: MachineBackupStatus }): React.JSX.Element {
  const line = proofLine(machine);
  const tone =
    line.tone === 'ok' ? 'text-state-ok' : line.tone === 'warn' ? 'text-state-warn' : line.tone === 'error' ? 'text-state-error' : 'text-ink-3';
  return (
    <p className={'text-2xs leading-relaxed ' + tone}>
      {line.text}
      {line.detail !== undefined ? <span className="text-ink-3"> — {line.detail}</span> : null}
    </p>
  );
}
