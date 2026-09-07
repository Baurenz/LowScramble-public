import { useEffect, useState } from 'react';
import type { MachineBackupStatus, MachineOs } from '@lowscramble/ipc';
import { Loader2, Plus, X } from 'lucide-react';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ErrorNotice } from '@/components/primitives/ErrorNotice';
import { api } from '@/lib/api';
import { describeError, type DescribedError } from '@/lib/errors';
import { useAppStore } from '@/store/useAppStore';

/**
 * Setting a machine up, and stopping.
 *
 * The form asks for three things and nothing else. Retention, the daily budget and the reserve are
 * settled decisions with one right answer (`--keep-daily 3 --keep-weekly 2`, 68 GiB, stop at 2 GiB
 * of account allowance left) — offering them as fields would invite a value that quietly breaks the
 * promise the panel makes about which days you can go back to, and a "0/0" retention would delete
 * every restore point on the next pass.
 *
 * What the form DOES spell out are the two facts a person cannot infer: nothing is restorable until
 * the first run finishes, and an unelevated Windows run silently leaves the locked system files out.
 */

const OS_LABEL: Record<MachineOs, string> = {
  windows: 'Windows',
  linux: 'Linux',
  macos: 'macOS',
  other: 'Other',
};

/** `win32` → `windows`. The daemon's platform, not the window's: the daemon is what runs restic. */
export function osForPlatform(platform: string | undefined): MachineOs {
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return 'linux';
  if (platform === 'darwin') return 'macos';
  return 'other';
}

/** The whole machine, which is the point — `C:\` on Windows, `/` everywhere else. */
function defaultSourceFor(os: MachineOs): string {
  return os === 'windows' ? 'C:\\' : '/';
}

export function SetUpMachineBackupDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const status = useAppStore((s) => s.status);
  const refresh = useAppStore((s) => s.refresh);

  const [displayName, setDisplayName] = useState('');
  const [os, setOs] = useState<MachineOs>('other');
  const [sources, setSources] = useState<string[]>(['']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    const guessed = osForPlatform(status?.platform);
    setOs(guessed);
    setDisplayName(status?.host !== undefined ? `${status.host} (${OS_LABEL[guessed]})` : '');
    setSources([defaultSourceFor(guessed)]);
    setError(undefined);
  }, [open, status?.host, status?.platform]);

  const cleaned = sources.map((s) => s.trim()).filter((s) => s !== '');
  const ready = displayName.trim() !== '' && cleaned.length > 0;

  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.machineBackupCreate({
        displayName: displayName.trim(),
        os,
        sourcePaths: cleaned,
      });
      if (!res.ok || res.data === undefined) {
        setError(describeError(res.error));
        return;
      }
      toast.success(`${res.data.machine.displayName} added — no restore point until the first run finishes.`);
      onOpenChange(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-md">Set up restore points</DialogTitle>
          <DialogDescription className="text-2xs leading-relaxed">
            A dated copy of this whole machine in Scramble Cloud, so you can put it back as it was
            today, yesterday, two days ago, about a week ago or about two weeks ago. It is encrypted
            before it leaves the machine and it never passes through another computer of yours.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="grid grid-cols-[1fr_auto] gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="mb-name" className="text-xs">
                Name
              </Label>
              <Input
                id="mb-name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="workstation (Windows)"
                className="h-8 text-xs"
              />
            </div>
            <div className="w-36 space-y-1.5">
              <Label htmlFor="mb-os" className="text-xs">
                System
              </Label>
              <Select value={os} onValueChange={(next) => setOs(next as MachineOs)}>
                <SelectTrigger id="mb-os" className="w-full text-xs" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(OS_LABEL) as MachineOs[]).map((value) => (
                    <SelectItem key={value} value={value} className="text-xs">
                      {OS_LABEL[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">What to capture</Label>
            {sources.map((source, index) => (
              <div key={index} className="flex items-center gap-1.5">
                <Input
                  value={source}
                  onChange={(e) =>
                    setSources((prev) => prev.map((entry, i) => (i === index ? e.target.value : entry)))
                  }
                  placeholder={defaultSourceFor(os)}
                  className="numeric h-8 text-xs"
                  aria-label={`Path ${String(index + 1)}`}
                />
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={sources.length === 1}
                  aria-label={`Remove path ${String(index + 1)}`}
                  onClick={() => setSources((prev) => prev.filter((_, i) => i !== index))}
                >
                  <X className="size-3" />
                </Button>
              </div>
            ))}
            <Button size="xs" variant="ghost" onClick={() => setSources((prev) => [...prev, ''])}>
              <Plus className="size-3" /> Another folder
            </Button>
            <p className="text-ink-3 text-2xs leading-relaxed">
              The drive root captures everything. The page file, the hibernation file, the recycle bin
              and the backup tool’s own cache are always left out — they are locked, meaningless to
              restore, and the hibernation file alone would change every single night.
            </p>
          </div>

          <p className="border-line bg-surface-2/50 text-ink-3 rounded-md border p-2.5 text-2xs leading-relaxed">
            <strong className="text-ink-2 font-medium">
              Nothing can be restored until the first run finishes.
            </strong>{' '}
            The first copy of a whole machine takes days of the daily upload allowance. Stopping is
            free and it never loses ground — but until one run completes end to end, there is no
            restore point at all.
          </p>

          {os === 'windows' ? (
            <p className="border-state-warn/30 bg-state-warn/8 text-ink-2 rounded-md border p-2.5 text-2xs leading-relaxed">
              Windows keeps its own system files open — the registry among them — and they can only be
              read through a shadow copy, which needs LowScramble to be running as administrator. If it
              is not, those files are left out and the restore point is marked{' '}
              <em>System files missing</em>: your data comes back, a bootable Windows does not.
            </p>
          ) : null}

          {error !== undefined ? <ErrorNotice error={error} /> : null}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={!ready || busy} onClick={() => void submit()}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            Set it up
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RemoveMachineBackupDialog({
  machine,
  onOpenChange,
}: {
  machine: MachineBackupStatus | undefined;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  const submit = async (): Promise<void> => {
    if (machine === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.machineBackupRemove(machine.id);
      if (!res.ok) {
        setError(describeError(res.error));
        return;
      }
      toast.success(`${machine.displayName} is no longer backed up.`);
      onOpenChange(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <AlertDialog open={machine !== undefined} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="text-md">
            Stop backing up {machine?.displayName ?? 'this machine'}?
          </AlertDialogTitle>
          <AlertDialogDescription className="text-2xs leading-relaxed">
            LowScramble forgets the configuration and starts no further runs.{' '}
            <strong className="text-ink-2 font-medium">
              The restore points already in the cloud are not deleted
            </strong>{' '}
            — they stay in the repository below, and adding this machine again picks them up. To free
            the space you would have to delete that folder yourself in Scramble Cloud.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <p className="numeric selectable text-ink-2 border-line bg-surface-2/50 rounded-md border p-2.5 text-2xs break-all">
          {machine?.repoPath}
        </p>

        {error !== undefined ? <ErrorNotice error={error} /> : null}

        <AlertDialogFooter>
          <AlertDialogCancel className="h-8 text-xs">Cancel</AlertDialogCancel>
          <Button size="sm" variant="destructive" disabled={busy} onClick={() => void submit()}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            Stop backing it up
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
