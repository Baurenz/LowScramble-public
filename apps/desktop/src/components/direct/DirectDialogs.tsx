import { useEffect, useState } from 'react';
import type { DirectFolderPairStatus, DirectTargetStatus } from '@lowscramble/ipc';
import { Loader2 } from 'lucide-react';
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
import { ErrorNotice } from '@/components/primitives/ErrorNotice';
import { FolderBrowser } from '@/components/folders/FolderBrowser';
import { api } from '@/lib/api';
import { describeError, type DescribedError } from '@/lib/errors';
import { useAppStore } from '@/store/useAppStore';

/**
 * Dialogs for direct sync targets.
 *
 * The target form asks for a host, a user and a key file, and says plainly what it does **not** do:
 * no password is ever accepted here. rclone's sftp backend authenticates with a key file, and a
 * password field would either be a lie or a secret this app has no business storing when the user
 * already has a working key.
 */

/** Whether the native folder picker is usable: only when the daemon is on THIS machine. */
function useNativePickerAllowed(): boolean {
  const connection = useAppStore((s) => s.connection);
  return connection?.info.mode === 'local';
}

function hostLabelFor(connection: { info: { mode: string; host?: string } } | undefined): string {
  if (connection?.info.mode === 'tailscale' && connection.info.host !== undefined) {
    return connection.info.host;
  }
  return 'this machine';
}

// ── add / edit a target ──────────────────────────────────────────────────────

export function AddDirectTargetDialog({
  open,
  onOpenChange,
  onAdded,
  /** Pre-fill for the common case — the caller knows which machine it is offering. */
  preset,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: (target: { id: string; displayName: string }) => void;
  preset?: { displayName: string; host: string; sshUser: string; defaultRemoteBasePath: string };
}): React.JSX.Element {
  const [displayName, setDisplayName] = useState('');
  const [host, setHost] = useState('');
  const [sshUser, setSshUser] = useState('');
  const [sshKeyPath, setSshKeyPath] = useState('');
  const [basePath, setBasePath] = useState('');
  const [mirrorUnc, setMirrorUnc] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    setDisplayName(preset?.displayName ?? '');
    setHost(preset?.host ?? '');
    setSshUser(preset?.sshUser ?? '');
    setBasePath(preset?.defaultRemoteBasePath ?? '');
    setSshKeyPath('');
    setMirrorUnc('');
    setError(undefined);
  }, [open, preset]);

  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.directTargetCreate({
        displayName: displayName.trim(),
        host: host.trim(),
        sshUser: sshUser.trim(),
        sshKeyPath: sshKeyPath.trim(),
        ...(basePath.trim() !== '' ? { defaultRemoteBasePath: basePath.trim() } : {}),
        ...(mirrorUnc.trim() !== '' ? { localMirrorUnc: mirrorUnc.trim() } : {}),
      });
      if (!res.ok || res.data === undefined) {
        setError(describeError(res.error));
        return;
      }
      toast.success(`${res.data.target.displayName} added.`);
      onAdded({ id: res.data.target.id, displayName: res.data.target.displayName });
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };

  const ready =
    displayName.trim() !== '' && host.trim() !== '' && sshUser.trim() !== '' && sshKeyPath.trim() !== '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-md">Add one of your machines</DialogTitle>
          <DialogDescription className="text-2xs leading-relaxed">
            A machine you reach over SSH — a NAS, a home server. Folders sent here go straight to it
            over Tailscale, with no Scramble Cloud in the path and no daily upload allowance to
            spend.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="dt-name" className="text-xs">
              Name
            </Label>
            <Input
              id="dt-name"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="homeserver"
              className="h-8 text-xs"
            />
          </div>

          <div className="grid grid-cols-[1fr_auto] gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="dt-host" className="text-xs">
                Host
              </Label>
              <Input
                id="dt-host"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="100.80.0.42"
                className="numeric h-8 text-xs"
              />
            </div>
            <div className="w-40 space-y-1.5">
              <Label htmlFor="dt-user" className="text-xs">
                SSH user
              </Label>
              <Input
                id="dt-user"
                value={sshUser}
                onChange={(e) => setSshUser(e.target.value)}
                placeholder="sam"
                className="numeric h-8 text-xs"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="dt-key" className="text-xs">
              SSH private key file
            </Label>
            <Input
              id="dt-key"
              value={sshKeyPath}
              onChange={(e) => setSshKeyPath(e.target.value)}
              placeholder="C:\Users\you\.ssh\id_rsa"
              className="numeric h-8 text-xs"
            />
            <p className="text-ink-3 text-2xs leading-relaxed">
              The full path to the key on the machine running the daemon. No password is asked for
              or stored — key authentication only.
            </p>
          </div>

          <p className="border-line bg-surface-2/50 text-ink-3 rounded-md border p-2.5 text-2xs leading-relaxed">
            When you add it, LowScramble records this machine’s SSH host keys and pins them. If they
            ever change, syncing stops instead of trusting a machine answering in its place. Adding
            fails rather than continuing unpinned if the machine cannot be reached right now.
          </p>

          <div className="space-y-1.5">
            <Label htmlFor="dt-base" className="text-xs">
              Default folder on that machine <span className="text-ink-3">(optional)</span>
            </Label>
            <Input
              id="dt-base"
              value={basePath}
              onChange={(e) => setBasePath(e.target.value)}
              placeholder="media"
              className="numeric h-8 text-xs"
            />
            <p className="text-ink-3 text-2xs leading-relaxed">
              Relative to whatever the SSH session opens in. Some servers (Synology among them) show
              shares at the top rather than the real filesystem root — check with your own SSH client
              if a path does not behave as expected.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="dt-mirror" className="text-xs">
              Windows network path to the same share <span className="text-ink-3">(optional)</span>
            </Label>
            <Input
              id="dt-mirror"
              value={mirrorUnc}
              onChange={(e) => setMirrorUnc(e.target.value)}
              placeholder="\\nas\share"
              className="numeric h-8 text-xs"
            />
            <p className="text-ink-3 text-2xs leading-relaxed">
              If this machine is also reachable as a mapped Windows share, paste its UNC path here —
              the remote-side path in each folder pair becomes clickable, opening it in Explorer
              instead of just showing it as text. Leave blank if there is no such mapping.
            </p>
          </div>

          {error !== undefined ? <ErrorNotice error={error} /> : null}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={!ready || busy} onClick={() => void submit()}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            Add machine
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── add a folder to a target ─────────────────────────────────────────────────

export function AddDirectFolderDialog({
  target,
  onOpenChange,
  /** Pre-filled local path + remote subpath, for a curated entry like a DJ library. */
  preset,
}: {
  target: DirectTargetStatus | undefined;
  onOpenChange: (open: boolean) => void;
  preset?: { localPath?: string; remoteSubpath?: string };
}): React.JSX.Element {
  const connection = useAppStore((s) => s.connection);
  const refresh = useAppStore((s) => s.refresh);
  const allowNativePicker = useNativePickerAllowed();

  const [localPath, setLocalPath] = useState<string | undefined>(undefined);
  const [remoteSubpath, setRemoteSubpath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  useEffect(() => {
    if (target === undefined) return;
    setLocalPath(preset?.localPath);
    setRemoteSubpath(preset?.remoteSubpath ?? target.defaultRemoteBasePath);
    setError(undefined);
  }, [target, preset]);

  const submit = async (): Promise<void> => {
    if (target === undefined || localPath === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.directFolderAdd({
        targetId: target.id,
        localPath,
        ...(remoteSubpath.trim() !== '' ? { remoteSubpath: remoteSubpath.trim() } : {}),
      });
      if (!res.ok) {
        setError(describeError(res.error));
        return;
      }
      toast.success('Folder added.');
      onOpenChange(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={target !== undefined} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="text-md">
            Send a folder to {target?.displayName ?? 'this machine'}
          </DialogTitle>
          <DialogDescription className="text-2xs leading-relaxed">
            Starts one-way: changes here are copied over there, and a file you delete locally is moved
            into a dated trash folder on the far side, never destroyed. You can switch it to two-way
            afterwards from the folder's own menu.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label className="text-xs">Folder on {hostLabelFor(connection)}</Label>
            <FolderBrowser
              value={localPath}
              onChange={setLocalPath}
              hostLabel={hostLabelFor(connection)}
              allowNativePicker={allowNativePicker}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="df-remote" className="text-xs">
              Where it lands on {target?.displayName ?? 'the machine'}
            </Label>
            <Input
              id="df-remote"
              value={remoteSubpath}
              onChange={(e) => setRemoteSubpath(e.target.value)}
              placeholder="media/engine-library"
              className="numeric h-8 text-xs"
            />
          </div>

          {error !== undefined ? <ErrorNotice error={error} /> : null}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={localPath === undefined || busy} onClick={() => void submit()}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            Add folder
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── removals ─────────────────────────────────────────────────────────────────

export function RemoveDirectFolderDialog({
  target,
  onOpenChange,
}: {
  target: { target: DirectTargetStatus; pair: DirectFolderPairStatus } | undefined;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  const submit = async (): Promise<void> => {
    if (target === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.directFolderRemove(target.target.id, target.pair.pairId);
      if (!res.ok) {
        setError(describeError(res.error));
        return;
      }
      toast.success('Folder removed.');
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
            LowScramble stops sending it. Nothing is deleted — the folder stays where it is, and
            everything already copied stays on {target?.target.displayName ?? 'the machine'}.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <p className="numeric selectable text-ink-2 border-line bg-surface-2/50 rounded-md border p-2.5 text-2xs break-all">
          {target?.pair.localPath}
        </p>

        {error !== undefined ? <ErrorNotice error={error} /> : null}

        <AlertDialogFooter>
          <AlertDialogCancel className="h-8 text-xs">Cancel</AlertDialogCancel>
          <Button size="sm" variant="destructive" disabled={busy} onClick={() => void submit()}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            Stop syncing it
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function RemoveDirectTargetDialog({
  target,
  onOpenChange,
}: {
  target: DirectTargetStatus | undefined;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  const folderCount = target?.folders.length ?? 0;

  const submit = async (): Promise<void> => {
    if (target === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.directTargetRemove(target.id);
      if (!res.ok) {
        setError(describeError(res.error));
        return;
      }
      toast.success(`${target.displayName} removed.`);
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
          <AlertDialogTitle className="text-md">
            Remove {target?.displayName ?? 'this machine'}?
          </AlertDialogTitle>
          <AlertDialogDescription className="text-2xs leading-relaxed">
            {folderCount === 0
              ? 'LowScramble forgets how to reach it. Nothing on either side is touched.'
              : `LowScramble forgets how to reach it and stops syncing ${String(folderCount)} ${folderCount === 1 ? 'folder' : 'folders'}. Nothing on either side is deleted.`}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {error !== undefined ? <ErrorNotice error={error} /> : null}

        <AlertDialogFooter>
          <AlertDialogCancel className="h-8 text-xs">Cancel</AlertDialogCancel>
          <Button size="sm" variant="destructive" disabled={busy} onClick={() => void submit()}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            Remove it
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
