import { useState } from 'react';
import type { DirectFolderPairStatus, DirectTargetStatus, SyncProgress } from '@lowscramble/ipc';
import {
  ArrowLeftRight,
  Ban,
  Loader2,
  MoreHorizontal,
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
import { PathText } from '@/components/primitives/PathText';
import { api } from '@/lib/api';
import { errorLine } from '@/lib/errors';
import {
  formatAbsolute,
  formatBytes,
  formatCount,
  formatEta,
  formatRate,
  formatRelative,
  joinMeta,
  percentOf,
} from '@/lib/format';
import { cn } from '@/lib/utils';
import { directPairTone, isActivePhase, useAppStore } from '@/store/useAppStore';

/**
 * One folder synced straight to the user's own machine over SSH.
 *
 * A deliberately simpler sibling of `vaults/FolderRow.tsx` rather than a shared component with
 * branches: that row carries quota holds, staged arrangements and conflict counts, and **none of
 * those exist here** — a direct pair never spends the Scramble allowance and never stages. It may,
 * like a vault pair, be one-way (`'backup'`, the default) or two-way (`'sync'`, bisync) — so the
 * mode chip, the resync action and the baseline warning below all mirror `FolderRow.tsx`'s.
 *
 * The one line of extra information this row carries that `FolderRow` does not is
 * `localLastModified` — "changed 3 h ago, synced 5 min ago" is the question a DJ library actually
 * raises, and it stays useful regardless of mode.
 */

const PHASE_LABEL: Record<SyncProgress['phase'], string> = {
  idle: 'Idle',
  queued: 'Queued',
  checking: 'Comparing',
  transferring: 'Sending',
  done: 'Finished',
  conflict: 'Conflicts need a decision',
  blocked: 'Waiting for your decision',
  error: 'Run failed',
  cancelled: 'Cancelled',
};

function laneState(
  pair: DirectFolderPairStatus,
  live: SyncProgress | undefined,
  queued: boolean,
): LaneState {
  if (!pair.enabled) return 'disabled';
  if (live?.phase === 'error') return 'error';
  if (queued || isActivePhase(live?.phase)) return 'active';
  return 'idle';
}

/**
 * True when the folder changed locally after its last successful sync — i.e. there is something to
 * send. Only ever shown as an informational chip: a direct pair syncs on demand, so "has changes"
 * is a fact about the folder, never a warning about the app.
 */
function hasUnsyncedChanges(pair: DirectFolderPairStatus): boolean {
  if (pair.localLastModified === undefined || pair.lastSync === undefined || !pair.lastSync.ok) {
    return false;
  }
  return Date.parse(pair.localLastModified) > Date.parse(pair.lastSync.at);
}

/**
 * The Windows UNC path for a pair's remote folder, when the target has a mirror configured.
 *
 * **`remoteSubpath` and `localMirrorUnc` overlap and the shared part must not be repeated.** A
 * `remoteSubpath` is relative to whatever root the SFTP session opens in, and on the servers this
 * feature targets (Synology) that root is the volume root with shares as top-level entries — so the
 * subpath already *starts with* the share name that `localMirrorUnc` already *ends with*. The live
 * config is exactly this shape: mirror `\\NasBox\Laurenz`, subpath `share/PRIMARY_SHARE`.
 * Naively joining them yields `\\NasBox\Laurenz\Laurenz\PRIMARY_SHARE`, which cannot exist —
 * every click would fail. The share segment is therefore dropped from the subpath when it duplicates
 * the one the mirror already names.
 *
 * Returns `undefined` when there is no mirror, so the caller renders plain text rather than a link.
 */
function uncFor(target: DirectTargetStatus, remoteSubpath: string): string | undefined {
  const mirror = target.localMirrorUnc;
  if (mirror === undefined || mirror.trim() === '') return undefined;

  const base = mirror.replace(/[\\/]+$/, '');
  const share = base.split('\\').pop()?.toLowerCase() ?? '';
  const segments = remoteSubpath.split('/').filter((s) => s !== '');
  // Drop the leading segment only when it IS the share this mirror already points at.
  if (segments[0]?.toLowerCase() === share) segments.shift();

  return segments.length === 0 ? base : `${base}\\${segments.join('\\')}`;
}

export function DirectFolderRow({
  target,
  pair,
  live,
  queued,
  onRemove,
}: {
  target: DirectTargetStatus;
  pair: DirectFolderPairStatus;
  live: SyncProgress | undefined;
  queued: boolean;
  onRemove: (pair: DirectFolderPairStatus) => void;
}): React.JSX.Element {
  const paused = useAppStore((s) => s.paused);
  const markQueued = useAppStore((s) => s.markQueued);
  const markEnabled = useAppStore((s) => s.markEnabled);
  const refresh = useAppStore((s) => s.refresh);
  const [pending, setPending] = useState(false);
  const [confirmModeChange, setConfirmModeChange] = useState(false);
  const [confirmResync, setConfirmResync] = useState(false);

  const running = queued || isActivePhase(live?.phase);
  const tone = directPairTone(pair, live, queued);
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
    // The progress/override maps are keyed by (vaultId, pairId), and the daemon deliberately
    // reuses `vaultId` to carry the target id on direct events — so the same key works here.
    markQueued(target.id, pair.pairId);
    await act('', () => api.directSyncNow(target.id, pair.pairId));
  };

  const setEnabled = async (enabled: boolean): Promise<void> => {
    markEnabled(target.id, pair.pairId, enabled);
    await act(enabled ? 'Folder resumed.' : 'Folder paused.', () =>
      api.directFolderUpdate(target.id, pair.pairId, { enabled }),
    );
    await refresh();
  };

  // Switching either direction invalidates the bisync baseline (`baselineInvalidatedBy` on the
  // daemon) — going two-way needs an explicit resync before anything can send, and coming back to
  // one-way leaves a stale baseline nothing would ever read again. Confirmed either way, not just
  // going two-way, so the user always sees why the next run behaves differently.
  const setMode = async (mode: 'backup' | 'sync'): Promise<void> => {
    await act(mode === 'sync' ? 'Folder set to two-way.' : 'Folder set to one-way.', () =>
      api.directFolderUpdate(target.id, pair.pairId, { mode }),
    );
    await refresh();
  };

  const resync = async (): Promise<void> => {
    await act('Baseline run started.', () => api.directSyncResync(target.id, pair.pairId));
  };

  const statusLine = ((): React.ReactNode => {
    if (!pair.enabled) return 'Paused — this folder is skipped until you resume it.';

    if (running && live !== undefined) {
      // Both figures are THIS RUN's. rclone's `totalBytes` is the run's whole workload and
      // `transferredBytes` resets to zero each run, and rclone skips whatever already matches on the
      // far end without counting it either way — so this pair can read "66 GiB of 112 GiB" while the
      // folder itself is 131 GiB and two-thirds already stored. Hence the explicit "this run": an
      // unqualified "X of Y" invites reading Y as the folder, which is what caused the confusion
      // this wording exists to end. The cumulative answer is the OverallBar below, not this line.
      //
      // ⚠ `totalBytes` is the TOTAL, never the remainder. An earlier version of this line called it
      // "left to send", which made "66.3 sent · 112 left" imply 178 GiB of work for a 131 GiB
      // folder — nonsense that (rightly) read as the sync redoing itself.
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
    if (live?.phase === 'error') {
      return `Last run failed${live.errors > 0 ? ` with ${formatCount(live.errors)} errors` : ''}. Nothing was deleted.`;
    }
    if (pair.lastSync === undefined) {
      return pair.localLastModified === undefined
        ? 'Never sent. This folder is not on this machine right now.'
        : `Never sent. Changed ${formatRelative(pair.localLastModified)}.`;
    }
    // A cancel is its own outcome, not a failure: the daemon logs it at `info`, and calling it
    // "Failed" in red told the user something broke when the Stop button had simply worked.
    if (pair.lastSync.cancelled === true) {
      return joinMeta(
        'Stopped',
        formatRelative(pair.lastSync.at),
        'Nothing was deleted — sending again picks up where it left off.',
      );
    }
    return joinMeta(
      pair.lastSync.ok ? 'Sent' : 'Failed',
      formatRelative(pair.lastSync.at),
      pair.localLastModified !== undefined
        ? `changed ${formatRelative(pair.localLastModified)}`
        : undefined,
      pair.lastSync.ok ? undefined : pair.lastSync.summary,
    );
  })();

  return (
    <div
      className={cn(
        'group hover:bg-surface-2/45 relative px-4 py-2.5 transition-colors',
        !pair.enabled ? 'opacity-65' : '',
      )}
    >
      <div className="flex items-center gap-3">
        <Led tone={tone} pulse={running} className="mt-px" />

        <PathText path={pair.localPath} max={40} className="text-ink min-w-0 flex-1 text-xs" />

        <Lane mode={pair.mode} state={laneState(pair, live, queued)} className="max-w-[120px]" />

        <PathText
          path={pair.remoteSubpath === '' ? '/' : pair.remoteSubpath}
          max={26}
          prefix={`${target.displayName}:`}
          local={false}
          {...(() => {
            const unc = uncFor(target, pair.remoteSubpath);
            return unc !== undefined ? { openAs: unc } : {};
          })()}
          className="text-ink-2 min-w-0 flex-1 text-xs"
        />

        <div className="flex shrink-0 items-center gap-1.5">
          <ModeChip mode={pair.mode} destination={target.displayName} trash={`${target.displayName}'s own trash folder`} />
          {hasUnsyncedChanges(pair) ? (
            <Chip tone="neutral" title="This folder changed after its last successful send.">
              Changed
            </Chip>
          ) : null}
          {!pair.enabled ? <Chip tone="offline">Paused</Chip> : null}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {running ? (
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={pending}
              aria-label={`Stop sending ${pair.localPath}`}
              title="Stop this run"
              onClick={() =>
                void act('Run cancelled.', () => api.directSyncCancel(target.id, pair.pairId))
              }
            >
              <Square className="size-3" />
            </Button>
          ) : (
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={pending || paused || !pair.enabled}
              aria-label={`Send ${pair.localPath} now`}
              title={paused ? 'Syncing is paused on this device' : 'Send now'}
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
              <DropdownMenuItem onSelect={() => void setEnabled(!pair.enabled)}>
                {pair.enabled ? <Ban className="size-3" /> : <Play className="size-3" />}
                {pair.enabled ? 'Pause this folder' : 'Resume this folder'}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setConfirmModeChange(true)}>
                <ArrowLeftRight className="size-3" />
                {pair.mode === 'sync' ? 'Make one-way' : 'Make two-way…'}
              </DropdownMenuItem>
              {pair.mode === 'sync' ? (
                <DropdownMenuItem onSelect={() => setConfirmResync(true)}>
                  <RotateCcw className="size-3" /> Resync…
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => onRemove(pair)}>
                <Trash2 className="size-3" /> Stop syncing this folder
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <p
        className={cn(
          'mt-1 pl-[19px] text-2xs',
          (live?.phase === 'error' || pair.lastSync?.ok === false) && pair.lastSync?.cancelled !== true
            ? 'text-state-error'
            : 'text-ink-3',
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

      {/* The reading that answers "is this folder cloned yet" — as opposed to the hairline below,
          which is only this run. Shown whenever the source folder could be measured, running or
          not, because "94 % of this folder is on the NAS" is just as worth knowing while idle. */}
      <OverallBar live={live} />

      {running ? (
        <ProgressHairline percent={percent} tone={live?.phase === 'error' ? 'error' : 'signal'} />
      ) : null}

      <AlertDialog open={confirmModeChange} onOpenChange={setConfirmModeChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-md">
              {pair.mode === 'sync'
                ? `Make this folder one-way to ${target.displayName}?`
                : `Make this folder two-way with ${target.displayName}?`}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-2xs leading-relaxed">
              {pair.mode === 'sync'
                ? "Changes will only ever be sent from this device — a file changed or deleted on the far end will no longer come back here. This device's existing baseline is discarded."
                : `A file added, changed or deleted on either side will be reflected on the other — a change made on ${target.displayName} (by anything writing there) flows back to this device, not just the other way. This needs a fresh baseline before it can run, so the next attempt starts with an explicit resync.`}
            </AlertDialogDescription>
          </AlertDialogHeader>

          <div className="border-line bg-surface-2/50 space-y-1.5 rounded-md border p-2.5">
            <p className="numeric selectable text-ink-2 text-2xs break-all">{pair.localPath}</p>
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel className="h-8 text-xs">Cancel</AlertDialogCancel>
            <Button
              size="sm"
              disabled={pending}
              onClick={() => {
                setConfirmModeChange(false);
                void setMode(pair.mode === 'sync' ? 'backup' : 'sync');
              }}
            >
              {pending ? <Loader2 className="size-3 animate-spin" /> : null}
              {pair.mode === 'sync' ? 'Make one-way' : 'Make two-way'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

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
              A deletion made on either side since the last successful run will not be recognised as a
              deletion — the file comes back from the other side instead of being removed.
            </p>
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel className="h-8 text-xs">Cancel</AlertDialogCancel>
            <Button
              size="sm"
              disabled={pending}
              onClick={() => {
                setConfirmResync(false);
                void resync();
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
