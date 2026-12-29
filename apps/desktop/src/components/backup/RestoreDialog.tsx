import { useCallback, useEffect, useRef, useState } from 'react';
import type { MachineBackupStatus, RestorePointInfo, SnapshotEntryInfo } from '@lowscramble/ipc';
import {
  ChevronRight,
  CornerLeftUp,
  File as FileIcon,
  Folder,
  Loader2,
  ShieldAlert,
  Square,
  SquareCheckBig,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Chip } from '@/components/primitives/Chip';
import { ErrorNotice } from '@/components/primitives/ErrorNotice';
import { api } from '@/lib/api';
import { describeError, type DescribedError } from '@/lib/errors';
import { formatBytes, formatCount, formatRelative, middleTruncate } from '@/lib/format';
import { newestGoodPoint } from '@/lib/restorePoints';
import { useAppStore } from '@/store/useAppStore';

/**
 * Pick a date, pick what to bring back, pick where to put it.
 *
 * ## The four things this dialog refuses to be vague about
 *
 * 1. **The target is a path on the machine that owns the backup**, not on whichever machine is
 *    showing this window. A restore runs on that daemon precisely so its repository passphrase
 *    never travels, and a user typing `D:\recovered` needs to know whose `D:` that is.
 * 2. **It restores INTO a folder, rebuilding the original tree underneath it.** Restoring
 *    `C:\Users\me\Music` into `D:\recovered` produces `D:\recovered\C\Users\me\Music` — not a
 *    merge into `D:\recovered`. Users expect one or the other, so it is stated rather than guessed.
 * 3. **A `no-vss` restore point cannot rebuild a working Windows.** It is a real, complete backup
 *    of everything that was readable, and every locked system file is absent from it. Shown on the
 *    date itself, where the choice is actually made.
 * 4. **"Check first" is a real `--dry-run`** — verified live to write nothing at all — and it is
 *    offered as the primary action for a reason: it answers "how much is this and did I pick the
 *    right things" without touching the disk.
 *
 * Nothing here restores in place over a running system, and that is deliberate rather than
 * unimplemented: the daemon refuses a non-empty target unless explicitly told otherwise, and the
 * files Windows holds open cannot be overwritten while it runs anyway.
 */
export function RestoreDialog({
  machine,
  open,
  onOpenChange,
}: {
  machine: MachineBackupStatus;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const restoreProgress = useAppStore((s) => s.restoreProgress[machine.id]);

  const [points, setPoints] = useState<RestorePointInfo[] | undefined>(undefined);
  const [snapshotId, setSnapshotId] = useState<string | undefined>(undefined);
  const [path, setPath] = useState<string>('/');
  const [parent, setParent] = useState<string | undefined>(undefined);
  const [entries, setEntries] = useState<SnapshotEntryInfo[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  const chosen = points?.find((p) => p.id === snapshotId);

  // Restore points first — the date is the first decision, and browsing needs one.
  useEffect(() => {
    if (!open) return;
    setError(undefined);
    void (async () => {
      const res = await api.machineRestorePoints(machine.id);
      if (res.ok && res.data !== undefined) {
        setPoints(res.data.restorePoints);
        setSnapshotId(newestGoodPoint(res.data.restorePoints)?.id);
      } else {
        setError(describeError(res.error));
      }
    })();
  }, [open, machine.id]);

  /**
   * Generation counter for in-flight listings.
   *
   * Without it, two browses race and the SLOWER one wins the render: click restore point S1 (a big
   * root listing starts), click S2 before it returns (a fast listing starts and paints), then S1's
   * response lands and overwrites the entries — leaving S2 in the header, S1's tree on screen, and
   * any path ticked from it sent as an `include` against S2's snapshot id. A `useRef` rather than
   * state because bumping it must not itself trigger a render.
   */
  const browseGeneration = useRef(0);

  const browse = useCallback(
    (to?: string) => {
      if (snapshotId === undefined) return;
      const generation = ++browseGeneration.current;
      setBrowsing(true);
      setError(undefined);
      void (async () => {
        const res = await api.machineBrowse(machine.id, snapshotId, to);
        // A newer browse has been issued since this one started — drop the answer entirely rather
        // than painting a listing the user has already navigated away from.
        if (generation !== browseGeneration.current) return;
        if (res.ok && res.data !== undefined) {
          setPath(res.data.path);
          setParent(res.data.parent);
          setEntries(res.data.entries);
          setTruncated(res.data.truncated === true);
        } else {
          setError(describeError(res.error));
        }
        setBrowsing(false);
      })();
    },
    [machine.id, snapshotId],
  );

  // A new date invalidates the listing AND the selection — the same path may not exist in it.
  useEffect(() => {
    if (snapshotId === undefined) return;
    setSelected(new Set());
    setEntries([]);
    browse(undefined);
  }, [snapshotId, browse]);

  const toggle = (entryPath: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(entryPath)) next.delete(entryPath);
      else next.add(entryPath);
      return next;
    });
  };

  const start = async (dryRun: boolean): Promise<void> => {
    if (snapshotId === undefined) return;
    if (target.trim().length === 0) {
      setError({
        code: 'bad_request',
        title: 'Pick a folder to restore into.',
        hint: `Type an absolute path on ${machine.displayName}.`,
        remedy: { kind: 'none' },
        actionable: true,
      });
      return;
    }
    setBusy(true);
    setError(undefined);
    const res = await api.machineRestore({
      machineId: machine.id,
      snapshotId,
      target: target.trim(),
      ...(selected.size > 0 ? { include: [...selected] } : {}),
      ...(dryRun ? { dryRun: true } : {}),
    });
    setBusy(false);
    if (res.ok) {
      toast.success(dryRun ? 'Checking what would come back…' : 'Restore started.');
      if (!dryRun) onOpenChange(false);
    } else {
      setError(describeError(res.error));
    }
  };

  const running = restoreProgress !== undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Restore from {machine.displayName}</DialogTitle>
          <DialogDescription>
            Files are written on <strong>{machine.displayName}</strong> itself — a restore runs on the
            machine that owns the backup, so its passphrase never leaves that device.
          </DialogDescription>
        </DialogHeader>

        {error !== undefined ? <ErrorNotice error={error} /> : null}

        {/* 1 — the date */}
        <div className="space-y-1.5">
          <Label className="text-2xs">Restore point</Label>
          {points === undefined ? (
            <p className="text-ink-3 text-2xs">
              <Loader2 className="mr-1 inline size-3 animate-spin" aria-hidden="true" />
              Listing the repository…
            </p>
          ) : points.length === 0 ? (
            <p className="text-ink-3 text-2xs">
              This machine has no restore points yet, so there is nothing to restore.
            </p>
          ) : (
            <div className="border-line max-h-32 space-y-1 overflow-y-auto rounded-md border p-1">
              {points.map((point) => (
                <button
                  key={point.id}
                  type="button"
                  onClick={() => setSnapshotId(point.id)}
                  className={
                    'hover:bg-surface-2 flex w-full items-center gap-2 rounded px-2 py-1 text-left ' +
                    (point.id === snapshotId ? 'bg-surface-2' : '')
                  }
                >
                  <span className="text-ink flex-1 truncate text-2xs">
                    {formatRelative(point.at)} · {point.shortId}
                  </span>
                  {point.sizeBytes !== undefined ? (
                    <span className="text-ink-3 numeric text-2xs">{formatBytes(point.sizeBytes)}</span>
                  ) : null}
                  {point.damaged === true ? (
                    <Chip
                      tone="warn"
                      title="Windows dropped the shadow copy while this backup was running. What is in it can be restored, but files are missing. Pick another day if you can."
                    >
                      Files missing
                    </Chip>
                  ) : null}
                  {point.vssMissing && machine.os === 'windows' ? (
                    <Chip
                      tone="warn"
                      title="Taken without a VSS snapshot: every file Windows held open is missing. Restores your data, cannot rebuild a working Windows."
                    >
                      no VSS
                    </Chip>
                  ) : null}
                </button>
              ))}
            </div>
          )}
        </div>

        {chosen?.vssMissing === true && machine.os === 'windows' ? (
          <div className="border-state-warn/35 bg-state-warn/10 flex items-start gap-2 rounded-md border p-2">
            <ShieldAlert className="text-state-warn mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <p className="text-ink-2 text-2xs">
              This restore point was taken without a VSS snapshot. Your files come back; the files
              Windows held open — the registry above all — are not in it, so it cannot rebuild a
              working Windows on its own.
            </p>
          </div>
        ) : null}

        {/* 2 — what to bring back */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label className="text-2xs">
              What to bring back{' '}
              <span className="text-ink-3 font-normal">
                {selected.size === 0
                  ? '— nothing ticked, so everything in this restore point'
                  : `— ${formatCount(selected.size)} selected`}
              </span>
            </Label>
            {parent !== undefined ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 text-2xs"
                disabled={browsing}
                onClick={() => browse(parent)}
              >
                <CornerLeftUp className="mr-1 size-3" aria-hidden="true" />
                Up
              </Button>
            ) : null}
          </div>
          <p className="text-ink-3 truncate text-2xs" title={path}>
            {middleTruncate(path, 70)}
          </p>
          <div className="border-line max-h-44 overflow-y-auto rounded-md border p-1">
            {browsing ? (
              <p className="text-ink-3 p-2 text-2xs">
                <Loader2 className="mr-1 inline size-3 animate-spin" aria-hidden="true" />
                Reading the restore point…
              </p>
            ) : entries.length === 0 ? (
              <p className="text-ink-3 p-2 text-2xs">Nothing here.</p>
            ) : (
              entries.map((entry) => {
                const isDir = entry.kind === 'dir';
                const ticked = selected.has(entry.path);
                return (
                  <div key={entry.path} className="hover:bg-surface-2 flex items-center gap-1 rounded px-1">
                    <button
                      type="button"
                      aria-label={ticked ? `Deselect ${entry.name}` : `Select ${entry.name}`}
                      onClick={() => toggle(entry.path)}
                      className="p-1"
                    >
                      {ticked ? (
                        <SquareCheckBig className="text-signal size-3.5" aria-hidden="true" />
                      ) : (
                        <Square className="text-ink-3 size-3.5" aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={!isDir}
                      onClick={() => isDir && browse(entry.path)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left disabled:cursor-default"
                    >
                      {isDir ? (
                        <Folder className="text-ink-3 size-3.5 shrink-0" aria-hidden="true" />
                      ) : (
                        <FileIcon className="text-ink-3 size-3.5 shrink-0" aria-hidden="true" />
                      )}
                      <span className="text-ink truncate text-2xs">{entry.name}</span>
                      {entry.sizeBytes !== undefined && !isDir ? (
                        <span className="text-ink-3 numeric ml-auto shrink-0 text-2xs">
                          {formatBytes(entry.sizeBytes)}
                        </span>
                      ) : null}
                      {isDir ? (
                        <ChevronRight className="text-ink-3 ml-auto size-3 shrink-0" aria-hidden="true" />
                      ) : null}
                    </button>
                  </div>
                );
              })
            )}
          </div>
          {truncated ? (
            <p className="text-ink-3 text-2xs">
              This folder holds more entries than can be listed at once — open a subfolder to narrow it.
            </p>
          ) : null}
        </div>

        {/* 3 — where it lands */}
        <div className="space-y-1.5">
          <Label htmlFor="restore-target" className="text-2xs">
            Restore into this folder on {machine.displayName}
          </Label>
          <Input
            id="restore-target"
            value={target}
            placeholder={machine.os === 'windows' ? 'D:\\recovered' : '/mnt/recovered'}
            onChange={(e) => setTarget(e.target.value)}
            className="text-2xs"
          />
          <p className="text-ink-3 text-2xs">
            The original folder structure is rebuilt underneath it, so nothing is merged into an
            existing tree. The folder must be empty or not exist yet.
          </p>
        </div>

        {running ? (
          <p className="text-signal numeric text-2xs">
            {restoreProgress.dryRun === true ? 'Checking' : 'Restoring'} —{' '}
            {formatBytes(restoreProgress.bytesDone)}
            {restoreProgress.totalBytes !== undefined
              ? ` of ${formatBytes(restoreProgress.totalBytes)}`
              : ''}
            {restoreProgress.errors > 0 ? ` · ${formatCount(restoreProgress.errors)} errors` : ''}
          </p>
        ) : null}

        <DialogFooter>
          {running ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void api.machineRestoreCancel(machine.id)}
            >
              Stop
            </Button>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            disabled={busy || running || snapshotId === undefined}
            onClick={() => void start(true)}
            title="Writes nothing at all — just reports what would come back and how much it is."
          >
            {busy ? <Loader2 className="mr-1 size-3 animate-spin" aria-hidden="true" /> : null}
            Check first
          </Button>
          <Button
            size="sm"
            disabled={busy || running || snapshotId === undefined}
            onClick={() => void start(false)}
          >
            Restore
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
