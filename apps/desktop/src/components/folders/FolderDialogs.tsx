import { useEffect, useState } from 'react';
import type { VaultMode } from '@lowscramble/core';
import type { FolderPairStatus, UploadPriority, VaultStatus } from '@lowscramble/ipc';
import { ArrowLeftRight, ArrowUp, Loader2, X } from 'lucide-react';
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { ErrorNotice } from '@/components/primitives/ErrorNotice';
import { TextField } from '@/components/primitives/Field';
import { api } from '@/lib/api';
import { describeError, type DescribedError } from '@/lib/errors';
import { basename, normaliseRemoteSubpath } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/useAppStore';

export interface FolderTarget {
  vault: VaultStatus;
  pair: FolderPairStatus;
}

const PRIORITIES: readonly { value: UploadPriority; label: string }[] = [
  { value: 'first', label: 'Go first' },
  { value: 'normal', label: 'Usual order' },
  { value: 'last', label: 'Go last' },
];

/**
 * Edit a folder pair.
 *
 * The local path is deliberately read-only: changing where a pair points is not an edit, it is a
 * different pair — and silently repointing one would strand the bisync baseline. Switching Two-way
 * → Backup or back is allowed, and says what that costs.
 */
export function EditFolderDialog({
  target,
  onOpenChange,
}: {
  target: FolderTarget | undefined;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const [mode, setMode] = useState<VaultMode>('sync');
  const [enabled, setEnabled] = useState(true);
  const [remoteSubpath, setRemoteSubpath] = useState('');
  const [excludes, setExcludes] = useState<string[]>([]);
  const [priority, setPriority] = useState<UploadPriority>('normal');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  useEffect(() => {
    if (target === undefined) return;
    setMode(target.pair.mode);
    setEnabled(target.pair.enabled);
    setRemoteSubpath(target.pair.remoteSubpath);
    setPriority(target.pair.uploadPriority ?? 'normal');
    // `FolderPairStatus` does not carry the pair's excludes, so the dialog starts from an empty
    // list and only sends one when the user actually edits it — see the note below the field.
    setExcludes([]);
    setDraft('');
    setError(undefined);
  }, [target]);

  const modeChanged = target !== undefined && mode !== target.pair.mode;
  const cleanedRemote = normaliseRemoteSubpath(remoteSubpath);

  const submit = async (): Promise<void> => {
    if (target === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.folderUpdate(target.vault.id, target.pair.pairId, {
        mode,
        enabled,
        ...(cleanedRemote !== target.pair.remoteSubpath ? { remoteSubpath: cleanedRemote } : {}),
        ...(excludes.length > 0 ? { excludes } : {}),
        uploadPriority: priority,
      });
      if (!res.ok) {
        setError(describeError(res.error));
        return;
      }
      toast.success('Folder updated.');
      onOpenChange(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={target !== undefined} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-md">
            {target === undefined ? 'Edit folder' : basename(target.pair.localPath)}
          </DialogTitle>
          <DialogDescription className="numeric selectable text-2xs">
            {target?.pair.localPath}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label className="text-ink text-xs font-medium">Direction</Label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                aria-pressed={mode === 'sync'}
                onClick={() => setMode('sync')}
                className={cn(
                  'flex items-center gap-2 rounded-md border px-3 py-2 text-xs transition-colors',
                  mode === 'sync' ? 'border-signal/50 bg-signal-wash text-ink' : 'border-line text-ink-2 hover:bg-surface-2',
                )}
              >
                <ArrowLeftRight className="size-3.5" aria-hidden="true" /> Two-way
              </button>
              <button
                type="button"
                aria-pressed={mode === 'backup'}
                onClick={() => setMode('backup')}
                className={cn(
                  'flex items-center gap-2 rounded-md border px-3 py-2 text-xs transition-colors',
                  mode === 'backup' ? 'border-signal/50 bg-signal-wash text-ink' : 'border-line text-ink-2 hover:bg-surface-2',
                )}
              >
                <ArrowUp className="size-3.5" aria-hidden="true" /> Backup
              </button>
            </div>

            {modeChanged ? (
              <p
                className={cn(
                  'text-2xs leading-relaxed',
                  mode === 'sync' ? 'text-state-warn' : 'text-ink-2',
                )}
              >
                {mode === 'sync'
                  ? 'Switching to Two-way means deletions start propagating: a file removed here will be removed in Scramble Cloud. The next run establishes a fresh baseline first.'
                  : 'Switching to Backup stops cloud changes from reaching this folder. Files deleted here will be moved to the vault’s trash in the cloud rather than removed.'}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label className="text-ink text-xs font-medium">When several folders are waiting</Label>
            <div className="grid grid-cols-3 gap-2">
              {PRIORITIES.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={priority === option.value}
                  onClick={() => setPriority(option.value)}
                  className={cn(
                    'rounded-md border px-2 py-1.5 text-xs transition-colors',
                    priority === option.value
                      ? 'border-signal/50 bg-signal-wash text-ink'
                      : 'border-line text-ink-2 hover:bg-surface-2',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {/* Says what it does NOT do, because the obvious reading is wrong: this is an ordering,
                not a reservation, and it never interrupts a folder that is already transferring. */}
            <p className="text-ink-3 text-2xs leading-relaxed">
              Decides the order folders start in when the day’s upload allowance is short. It does
              not stop a folder that is already running, and it does not reserve anything.
            </p>
          </div>

          <TextField
            label="Where it lands in the vault"
            value={remoteSubpath}
            mono
            onChange={setRemoteSubpath}
            hint={
              cleanedRemote !== target?.pair.remoteSubpath
                ? 'Changing this moves the folder to a new place in the vault. The next run re-uploads its contents there.'
                : undefined
            }
          />

          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="pair-enabled" className="text-ink text-xs font-medium">
                Include in runs
              </Label>
              <p className="text-ink-3 mt-0.5 text-2xs">
                Off keeps the folder configured but skips it entirely.
              </p>
            </div>
            <Switch id="pair-enabled" checked={enabled} onCheckedChange={setEnabled} />
          </div>

          <div className="space-y-2">
            <Label className="text-ink text-xs font-medium">Replace the skip list</Label>
            <div className="flex items-center gap-2">
              <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && draft.trim() !== '') {
                    event.preventDefault();
                    setExcludes((c) => (c.includes(draft.trim()) ? c : [...c, draft.trim()]));
                    setDraft('');
                  }
                }}
                placeholder="e.g. node_modules/**"
                className="numeric h-7 text-xs"
                autoComplete="off"
                spellCheck={false}
                aria-label="Exclude pattern"
              />
              <Button
                size="xs"
                variant="secondary"
                disabled={draft.trim() === ''}
                onClick={() => {
                  setExcludes((c) => (c.includes(draft.trim()) ? c : [...c, draft.trim()]));
                  setDraft('');
                }}
              >
                Add
              </Button>
            </div>
            {excludes.length > 0 ? (
              <ul className="flex flex-wrap gap-1.5">
                {excludes.map((glob) => (
                  <li key={glob}>
                    <span className="border-line bg-surface-2 numeric inline-flex items-center gap-1 rounded-sm border px-1.5 py-px text-2xs">
                      {glob}
                      <button
                        type="button"
                        onClick={() => setExcludes((c) => c.filter((g) => g !== glob))}
                        className="text-ink-3 hover:text-state-error transition-colors"
                        aria-label={`Remove ${glob}`}
                      >
                        <X className="size-2.5" />
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="text-ink-3 text-2xs">
              The daemon reports a folder’s status but not its current patterns, so this list starts empty.
              Adding anything here replaces the folder’s whole skip list; leaving it empty keeps the
              existing one untouched.
            </p>
          </div>
        </div>

        {error !== undefined ? <ErrorNotice error={error} /> : null}

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy} onClick={() => void submit()}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            Save changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Stop syncing a folder. Explicitly non-destructive on both sides — the whole point of naming it
 * "remove from LowScramble" rather than "delete".
 */
export function RemoveFolderDialog({
  target,
  onOpenChange,
}: {
  target: FolderTarget | undefined;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  useEffect(() => setError(undefined), [target]);

  const submit = async (): Promise<void> => {
    if (target === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.folderRemove(target.vault.id, target.pair.pairId);
      if (!res.ok) {
        setError(describeError(res.error));
        return;
      }
      toast.success(`${basename(target.pair.localPath)} is no longer syncing.`);
      onOpenChange(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <AlertDialog open={target !== undefined} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="text-md">Stop syncing this folder?</AlertDialogTitle>
          <AlertDialogDescription className="text-2xs leading-relaxed">
            <span className="numeric text-ink">{target?.pair.localPath}</span> stays exactly as it is on
            disk, and everything already uploaded stays in{' '}
            <span className="numeric text-ink">{target?.vault.name}</span>. LowScramble just stops
            connecting the two.
          </AlertDialogDescription>
        </AlertDialogHeader>

        {error !== undefined ? <ErrorNotice error={error} /> : null}

        <AlertDialogFooter>
          <AlertDialogCancel className="h-8 text-xs">Keep syncing</AlertDialogCancel>
          <Button size="sm" variant="destructive" disabled={busy} onClick={() => void submit()}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            Stop syncing
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
