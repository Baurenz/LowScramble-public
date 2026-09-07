import { useState } from 'react';
import type { FolderPairStatus, SyncProgress, VaultStatus } from '@lowscramble/ipc';
import {
  Ban,
  CircleSlash,
  CalendarOff,
  Hourglass,
  Loader2,
  MoreHorizontal,
  Pencil,
  Play,
  RotateCcw,
  Square,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Chip, ModeChip } from '@/components/primitives/Chip';
import { Lane, ProgressHairline, type LaneState } from '@/components/primitives/Lane';
import { OverallBar } from '@/components/primitives/OverallBar';
import { Led } from '@/components/primitives/Led';
import { PathText, RemotePath } from '@/components/primitives/PathText';
import { api } from '@/lib/api';
import { errorLine } from '@/lib/errors';
import {
  formatBytes,
  formatCount,
  formatEta,
  formatQuotaBytes,
  formatRate,
  formatRelative,
  formatAbsolute,
  formatWhen,
  joinMeta,
  percentOf,
} from '@/lib/format';
import { cn } from '@/lib/utils';
import { isActivePhase, pairTone, useAppStore } from '@/store/useAppStore';

/**
 * One folder pair.
 *
 * The row is a diagram: local path on the left, the transfer lane in the middle showing direction
 * and live movement, remote destination on the right. Progress is a hairline along the row's own
 * bottom edge rather than a separate bar, so a syncing folder reads as *the row itself* being
 * active. Every optional field from `SyncProgress` is guarded — rclone frequently does not know the
 * total size, and an invented percentage would be worse than an honest indeterminate sweep.
 */

const PHASE_LABEL: Record<SyncProgress['phase'], string> = {
  idle: 'Idle',
  queued: 'Queued',
  checking: 'Comparing',
  transferring: 'Transferring',
  done: 'Finished',
  conflict: 'Conflicts need a decision',
  // Not "failed" — the run was declined before it started and nothing was touched.
  blocked: 'Waiting for your decision',
  error: 'Run failed',
  cancelled: 'Cancelled',
};

function laneState(pair: FolderPairStatus, live: SyncProgress | undefined, queued: boolean): LaneState {
  if (!pair.enabled) return 'disabled';
  if (pair.conflictCount > 0 || live?.phase === 'conflict') return 'conflict';
  if (live?.phase === 'error') return 'error';
  if (queued || isActivePhase(live?.phase)) return 'active';
  // After `active`, so a pair that is running *now* still reads as running even if a hold is on
  // record — the live fact wins over the historical one.
  if (pair.hold !== undefined) return pair.hold.kind === 'parked' ? 'error' : 'held';
  return 'idle';
}

export function FolderRow({
  vault,
  pair,
  live,
  queued,
  onEdit,
  onRemove,
  onReview,
}: {
  vault: VaultStatus;
  pair: FolderPairStatus;
  live: SyncProgress | undefined;
  queued: boolean;
  onEdit: (pair: FolderPairStatus) => void;
  onRemove: (pair: FolderPairStatus) => void;
  /** Open the quota decision for this pair. */
  onReview: (pair: FolderPairStatus) => void;
}): React.JSX.Element {
  const needsDecision =
    pair.hold?.kind === 'needs-decision' && pair.hold.acknowledgedAt === undefined
      ? pair.hold
      : undefined;
  // Read from the PAIR, not from the hold. Staging outlives every particular hold — the hold is
  // cleared the moment a slice starts, and a `parked` hold has no `staged` field at all — so a
  // hold-derived flag hid the arrangement exactly when it was still running and left the only way
  // to stop it unreachable from the GUI.
  const staged = pair.staged === true;
  const paused = useAppStore((s) => s.paused);
  const markQueued = useAppStore((s) => s.markQueued);
  const markEnabled = useAppStore((s) => s.markEnabled);
  const refresh = useAppStore((s) => s.refresh);
  const [pending, setPending] = useState(false);
  const [confirmResync, setConfirmResync] = useState(false);

  const running = queued || isActivePhase(live?.phase);
  const tone = pairTone(pair, live, queued);
  const percent = running ? percentOf(live?.transferredBytes, live?.totalBytes) : undefined;

  const act = async (
    label: string,
    call: () => Promise<{ ok: boolean; error?: { code: string; message: string } }>,
  ): Promise<void> => {
    setPending(true);
    try {
      const res = await call();
      if (!res.ok) toast.error(errorLine(res.error));
      else if (label !== '') toast.success(label);
    } finally {
      setPending(false);
    }
  };

  const syncNow = async (): Promise<void> => {
    markQueued(vault.id, pair.pairId); // optimistic; the first progress event replaces it
    await act('', () => api.syncNow(vault.id, pair.pairId));
  };

  const stopStaging = async (): Promise<void> => {
    await act('No longer sending this folder in daily parts.', () =>
      api.syncUnstage(vault.id, pair.pairId),
    );
    await refresh();
  };

  const setEnabled = async (enabled: boolean): Promise<void> => {
    markEnabled(vault.id, pair.pairId, enabled); // reconciled by the next status event
    await act(enabled ? 'Folder resumed.' : 'Folder paused.', () =>
      api.folderUpdate(vault.id, pair.pairId, { enabled }),
    );
    await refresh();
  };

  // ── the status line: exactly one truth, chosen by precedence ──────────────
  const statusLine = ((): React.ReactNode => {
    if (!pair.enabled) return 'Paused — this folder is skipped by scheduled and manual runs.';

    if (running && live !== undefined) {
      // Same wording as `DirectFolderRow` and for the same reason — see the fuller note there.
      // `totalBytes` is this RUN's whole workload (never the remainder), and rclone does not count
      // what it skips, so "this run" is load-bearing: Y is not the folder's size.
      return joinMeta(
        PHASE_LABEL[live.phase],
        live.totalBytes === undefined
          ? `${formatBytes(live.transferredBytes)} sent`
          : `${formatBytes(live.transferredBytes)} of ${formatBytes(live.totalBytes)} this run`,
        live.speedBps !== undefined ? formatRate(live.speedBps) : undefined,
        formatEta(live.etaSeconds),
        live.totalFiles !== undefined
          ? `${formatCount(live.files)} of ${formatCount(live.totalFiles)} files this run`
          : undefined,
      );
    }
    if (queued) return 'Queued — waiting for the daemon to pick it up.';

    // Ahead of the `error` branch, and read from `pair.hold` rather than `live.phase`: the hold is
    // the durable fact (it survives a reconnect), while `live` is wiped when the window reconnects.
    // A declined run also *is* a failed `lastSync`, so without this it rendered as
    // "Failed · 4 min ago · This would upload 113 GB…" — red, for the safety net working.
    if (pair.hold !== undefined) {
      const hold = pair.hold;
      if (hold.kind === 'needs-decision') {
        if (hold.acknowledgedAt !== undefined) {
          return 'Held — you chose to decide later. Nothing runs until you choose.';
        }
        if (hold.plan?.daysNeeded !== undefined) {
          return `Waiting on you — ${formatQuotaBytes(hold.plan.bytes)} to upload, about ${String(hold.plan.daysNeeded)} days of the daily allowance. Nothing has run.`;
        }
        if (hold.plan !== undefined) {
          return `Waiting on you — ${formatQuotaBytes(hold.plan.bytes)} to upload, ${formatQuotaBytes(hold.plan.remainingBytes)} of today’s allowance left. Nothing has run.`;
        }
        return 'Waiting on you — this run was declined to stay inside the daily upload allowance.';
      }
      if (hold.kind === 'waiting-for-quota') {
        // A staged folder gets its own line, and it counts DOWN. Every slice of a multi-day upload
        // looks identical from the outside, so the remaining-days figure — re-measured by the run
        // that just finished — is the only visible evidence that it is getting anywhere.
        if (hold.cause === 'budget-spent') {
          const left =
            hold.plan?.daysNeeded !== undefined
              ? ` About ${String(hold.plan.daysNeeded)} ${hold.plan.daysNeeded === 1 ? 'day' : 'days'} to go.`
              : '';
          return `Today’s slice is done. Continues at ${formatWhen(hold.until)}.${left}`;
        }
        return hold.cause === 'you-chose-to-wait'
          ? `Waiting for the upload allowance. Starts on its own at ${formatWhen(hold.until)}.`
          : `Today’s upload allowance is used up. Picks up again on its own at ${formatWhen(hold.until)}.`;
      }
      return hold.needsResync
        ? 'Stopped retrying. Rebuild the baseline once to resume.'
        : 'Stopped retrying after repeated failures. Fix the problem, then Sync now to resume.';
    }
    // Staged with no hold: a slice ran and failed for an ordinary reason. Say BOTH — the failure
    // and the fact that a daily arrangement is still in force — because "Failed" alone reads as
    // "this folder has stopped", and the user has no other clue that it will try again tomorrow.
    if (staged) {
      const why =
        live?.phase === 'error' || pair.lastSync?.ok === false
          ? `The last slice failed${pair.lastSync !== undefined ? `: ${pair.lastSync.summary}` : ''}.`
          : 'Waiting for its next slice.';
      return `Sending a slice a day. ${why} Nothing was deleted.`;
    }
    if (live?.phase === 'error') {
      return `Last run failed${live.errors > 0 ? ` with ${formatCount(live.errors)} errors` : ''}. Nothing was deleted.`;
    }
    if (pair.needsResync) {
      return 'No baseline yet. Two-way sync needs one baseline run before it can tell an edit from a deletion.';
    }
    if (pair.lastSync === undefined) return 'Never synced.';
    return joinMeta(
      pair.lastSync.ok ? 'Synced' : 'Failed',
      formatRelative(pair.lastSync.at),
      pair.lastSync.summary,
    );
  })();

  return (
    <div
      className={cn(
        'group hover:bg-surface-2/45 relative px-4 py-2.5 transition-colors',
        !pair.enabled ? 'opacity-65' : '',
      )}
    >
      {/* ── the diagram ───────────────────────────────────────────────────── */}
      <div className="flex items-center gap-3">
        <Led tone={tone} pulse={running} className="mt-px" />

        <PathText path={pair.localPath} max={40} className="text-ink min-w-0 flex-1 text-xs" />

        <Lane mode={pair.mode} state={laneState(pair, live, queued)} className="max-w-[120px]" />

        <RemotePath
          vaultName={vault.name}
          subpath={pair.remoteSubpath}
          max={26}
          className="text-ink-2 min-w-0 flex-1 text-xs"
        />

        <div className="flex shrink-0 items-center gap-1.5">
          <ModeChip mode={pair.mode} />
          {pair.conflictCount > 0 ? (
            <Chip tone="error" title="Both sides changed. Nothing is overwritten until you choose.">
              {pair.conflictCount} {pair.conflictCount === 1 ? 'conflict' : 'conflicts'}
            </Chip>
          ) : null}
          {pair.needsResync ? <Chip tone="warn">No baseline</Chip> : null}
          {!pair.enabled ? <Chip tone="offline">Paused</Chip> : null}
        </div>

        {/* Actions: the common one is always visible, the rest live in the menu. */}
        <div className="flex shrink-0 items-center gap-0.5">
          {running ? (
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={pending}
              aria-label={`Stop syncing ${pair.localPath}`}
              title="Stop this run"
              onClick={() => void act('Run cancelled.', () => api.cancel(vault.id, pair.pairId))}
            >
              <Square className="size-3" />
            </Button>
          ) : needsDecision !== undefined ? (
            // Play is replaced, not merely disabled: pressing it would re-run the identical
            // two-sided dry-run listing over the single-core bridge to reach the identical
            // refusal. The only useful action here is to answer the question.
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Decide how to sync ${pair.localPath}`}
              title="This folder needs a decision before it can run"
              onClick={() => onReview(pair)}
            >
              <Hourglass className="text-state-warn size-3" />
            </Button>
          ) : (
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={pending || paused || !pair.enabled || vault.state !== 'unlocked'}
              aria-label={`Sync ${pair.localPath} now`}
              title={
                paused
                  ? 'Syncing is paused on this device'
                  : vault.state !== 'unlocked'
                    ? 'Unlock the vault first'
                    : 'Sync now'
              }
              onClick={() => void syncNow()}
            >
              <Play className="size-3" />
            </Button>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-xs" variant="ghost" aria-label={`More actions for ${pair.localPath}`}>
                <MoreHorizontal className="size-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem onSelect={() => onEdit(pair)}>
                <Pencil className="size-3" /> Edit folder
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void setEnabled(!pair.enabled)}>
                {pair.enabled ? <Ban className="size-3" /> : <Play className="size-3" />}
                {pair.enabled ? 'Pause this folder' : 'Resume this folder'}
              </DropdownMenuItem>
              {/*
                * Only for a folder actually under a standing daily arrangement. Withdrawing the
                * answer brings the question back — the folder still does not fit in a day — which is
                * exactly right, and is why this does NOT also pause the folder: `enabled` belongs to
                * the user, and staging is ours.
                */}
              {staged ? (
                <DropdownMenuItem onSelect={() => void stopStaging()}>
                  <CalendarOff className="size-3" /> Stop sending it daily
                </DropdownMenuItem>
              ) : null}
              {/*
                * Resync is not a refresh — it re-establishes the bisync baseline, which decides
                * what counts as a deletion on the next run. It gets the same confirmation gate as
                * removing a folder rather than firing straight off a menu click.
                */}
              <DropdownMenuItem onSelect={() => setConfirmResync(true)}>
                <RotateCcw className="size-3" /> Rebuild the baseline…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => onRemove(pair)}>
                <Trash2 className="size-3" /> Remove from LowScramble
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* ── one line of truth ─────────────────────────────────────────────── */}
      <p
        className={cn(
          'mt-1 pl-[19px] text-2xs',
          live?.phase === 'error' ? 'text-state-error' : pair.needsResync ? 'text-state-warn' : 'text-ink-3',
        )}
        {...(pair.lastSync !== undefined ? { title: formatAbsolute(pair.lastSync.at) } : {})}
      >
        {statusLine}
      </p>

      {running && live?.currentFile !== undefined && live.currentFile !== '' ? (
        <p className="numeric text-ink-3 mt-0.5 truncate pl-[19px] text-2xs" title={live.currentFile}>
          {live.currentFile}
        </p>
      ) : null}

      {/* How much of this folder is on the far end overall — see OverallBar. Distinct from the
          hairline below, which is only this run's slice of work. */}
      <OverallBar live={live} />

      {/* ── progress lives on the row's own edge ──────────────────────────── */}
      {running ? (
        <ProgressHairline percent={percent} tone={live?.phase === 'error' ? 'error' : 'signal'} />
      ) : null}

      <AlertDialog open={confirmResync} onOpenChange={setConfirmResync}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-md">Rebuild the baseline for this folder?</AlertDialogTitle>
            <AlertDialogDescription className="text-2xs leading-relaxed">
              LowScramble compares both sides against a stored baseline to tell an edit from a deletion.
              Rebuilding it throws that history away and treats what is on both sides right now as the
              new starting point.
            </AlertDialogDescription>
          </AlertDialogHeader>

          <div className="border-line bg-surface-2/50 space-y-1.5 rounded-md border p-2.5">
            <p className="numeric selectable text-ink-2 text-2xs break-all">{pair.localPath}</p>
            <p className="text-ink-3 text-2xs leading-relaxed">
              {pair.needsResync
                ? 'This folder has no baseline yet, so this is the run that establishes one. Nothing is deleted.'
                : 'A deletion made on either side since the last successful run will not be recognised as a deletion — the file comes back from the other side instead of being removed.'}
            </p>
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel className="h-8 text-xs">Cancel</AlertDialogCancel>
            <Button
              size="sm"
              disabled={pending}
              onClick={() => {
                setConfirmResync(false);
                void act('Baseline run started.', () => api.resync(vault.id, pair.pairId));
              }}
            >
              {pending ? <Loader2 className="size-3 animate-spin" /> : null}
              Rebuild the baseline
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Shown in place of the row list when a vault has no folders on this device. */
export function NoFoldersRow({ onAdd }: { onAdd: () => void }): React.JSX.Element {
  return (
    <div className="flex items-center gap-3 px-4 py-4">
      <CircleSlash className="text-ink-3 size-3.5 shrink-0" aria-hidden="true" />
      <p className="text-ink-3 flex-1 text-xs">
        This vault has no folders on this device. Its contents are still in Scramble Cloud.
      </p>
      <Button size="xs" variant="secondary" onClick={onAdd}>
        Add a folder
      </Button>
    </div>
  );
}
