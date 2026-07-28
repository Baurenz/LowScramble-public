import { useEffect, useState } from 'react';
import type { VaultMode } from '@lowscramble/core';
import type { VaultStatus } from '@lowscramble/ipc';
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
import { SecretField, TextField } from '@/components/primitives/Field';
import { api } from '@/lib/api';
import { describeError, type DescribedError } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/useAppStore';

/** Unlock a vault: the passphrase travels inward once and is never held by this window. */
export function UnlockVaultDialog({
  vault,
  onOpenChange,
}: {
  vault: VaultStatus | undefined;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  useEffect(() => {
    setPassphrase('');
    setError(undefined);
  }, [vault?.id]);

  const submit = async (): Promise<void> => {
    if (vault === undefined || passphrase === '') return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.vaultUnlock(vault.id, passphrase);
      if (!res.ok) {
        setError(describeError(res.error));
        return;
      }
      setPassphrase('');
      toast.success(`${vault.name} unlocked.`);
      onOpenChange(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={vault !== undefined} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-md">Unlock {vault?.name}</DialogTitle>
          <DialogDescription className="text-2xs">
            The key stays in the daemon's memory until the vault is locked again or the daemon restarts.
          </DialogDescription>
        </DialogHeader>

        <SecretField
          label="Vault passphrase"
          value={passphrase}
          onChange={setPassphrase}
          autoFocus
          autoComplete="current-password"
          onSubmit={() => void submit()}
        />

        {error !== undefined ? <ErrorNotice error={error} /> : null}

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy || passphrase === ''} onClick={() => void submit()}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            Unlock
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Rename a vault and change the direction newly-added folders inherit. */
export function VaultSettingsDialog({
  vault,
  onOpenChange,
}: {
  vault: VaultStatus | undefined;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const [name, setName] = useState('');
  /*
   * `undefined` = "the user has not touched this", and it stays that way unless they click.
   *
   * `VaultStatus` carries no `defaultMode`, so this dialog cannot know the vault's current value.
   * Pre-selecting "Two-way" and always sending it meant that renaming a Backup-default vault
   * silently flipped its default direction to the one that propagates deletions — a delete-safety
   * regression triggered by an unrelated edit. An unknown value is left alone instead of guessed.
   */
  const [defaultMode, setDefaultMode] = useState<VaultMode | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  useEffect(() => {
    setName(vault?.name ?? '');
    setDefaultMode(undefined);
    setError(undefined);
    // Keyed on the vault's identity only: re-keying on `name` would wipe what the user is typing
    // the moment a status event echoed the old name back.
  }, [vault?.id]);

  const submit = async (): Promise<void> => {
    if (vault === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.vaultUpdate(vault.id, {
        name: name.trim(),
        ...(defaultMode !== undefined ? { defaultMode } : {}),
      });
      if (!res.ok) {
        setError(describeError(res.error));
        return;
      }
      toast.success('Vault updated.');
      onOpenChange(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={vault !== undefined} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-md">Vault settings</DialogTitle>
          <DialogDescription className="text-2xs">
            Applies to the vault itself. Folders keep the direction they were added with.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <TextField label="Name" value={name} onChange={setName} autoFocus />

          <div className="space-y-1.5">
            <Label className="text-ink text-xs font-medium">Direction for new folders</Label>
            <div className="grid grid-cols-2 gap-2">
              {(['sync', 'backup'] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={defaultMode === option}
                  onClick={() => setDefaultMode(option)}
                  className={cn(
                    'rounded-md border px-3 py-2 text-left text-xs transition-colors',
                    defaultMode === option
                      ? 'border-signal/50 bg-signal-wash text-ink'
                      : 'border-line text-ink-2 hover:bg-surface-2',
                  )}
                >
                  {option === 'sync' ? 'Two-way' : 'Backup'}
                </button>
              ))}
            </div>
            <p className="text-ink-3 text-2xs">
              {defaultMode === undefined
                ? 'The daemon reports a vault’s status but not its current default, so nothing is preselected. Leave this alone and the vault keeps whatever it has.'
                : 'Only a starting point — you pick a direction for every folder as you add it.'}
            </p>
          </div>
        </div>

        {error !== undefined ? <ErrorNotice error={error} /> : null}

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy || name.trim() === ''} onClick={() => void submit()}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            Save changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Delete a vault.
 *
 * Two very different actions behind one word, so they are two explicit choices rather than a
 * checkbox: forgetting the vault on this device, or destroying its ciphertext in Scramble Cloud.
 * The destructive one additionally requires typing the vault's name — an AlertDialog button alone
 * is too easy to hit for something that is not recoverable.
 */
export function DeleteVaultDialog({
  vault,
  onOpenChange,
}: {
  vault: VaultStatus | undefined;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const [deleteRemote, setDeleteRemote] = useState(false);
  const [typedName, setTypedName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  useEffect(() => {
    setDeleteRemote(false);
    setTypedName('');
    setError(undefined);
  }, [vault?.id]);

  const nameMatches = vault !== undefined && typedName.trim() === vault.name;
  const canSubmit = vault !== undefined && (!deleteRemote || nameMatches);

  const submit = async (): Promise<void> => {
    if (vault === undefined || !canSubmit) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.vaultDelete(vault.id, deleteRemote);
      if (!res.ok) {
        setError(describeError(res.error));
        return;
      }
      toast.success(
        deleteRemote ? `${vault.name} and its cloud contents were deleted.` : `${vault.name} was removed from this device.`,
      );
      onOpenChange(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <AlertDialog open={vault !== undefined} onOpenChange={onOpenChange}>
      <AlertDialogContent className="sm:max-w-lg">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-md">Delete {vault?.name}?</AlertDialogTitle>
          <AlertDialogDescription className="text-2xs">
            Choose what happens to the encrypted copy in Scramble Cloud. Files already on this device are
            never touched either way.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="space-y-2">
          <button
            type="button"
            aria-pressed={!deleteRemote}
            onClick={() => setDeleteRemote(false)}
            className={cn(
              'block w-full rounded-lg border p-3 text-left transition-colors',
              !deleteRemote ? 'border-signal/50 bg-signal-wash' : 'border-line hover:bg-surface-2',
            )}
          >
            <span className="text-ink block text-xs font-semibold">Remove it from this device</span>
            <span className="text-ink-2 mt-1 block text-2xs leading-relaxed">
              LowScramble stops syncing the vault and forgets its folder pairs. The encrypted data stays
              in Scramble Cloud and can be set up again later with the same passphrase.
            </span>
          </button>

          <button
            type="button"
            aria-pressed={deleteRemote}
            onClick={() => setDeleteRemote(true)}
            className={cn(
              'block w-full rounded-lg border p-3 text-left transition-colors',
              deleteRemote ? 'border-state-error/50 bg-state-error/8' : 'border-line hover:bg-surface-2',
            )}
          >
            <span className="text-ink block text-xs font-semibold">
              Delete the vault’s contents in Scramble Cloud
            </span>
            <span className="text-ink-2 mt-1 block text-2xs leading-relaxed">
              Destroys the ciphertext stored under{' '}
              <span className="numeric">{vault?.scrambleRemotePath}</span>. Nobody can recover it — not
              with the passphrase, not from a backup we hold. There is no undo.
            </span>
          </button>

          {deleteRemote ? (
            <div className="space-y-1.5 pt-1">
              <Label htmlFor="confirm-vault-name" className="text-ink text-xs font-medium">
                Type <span className="numeric">{vault?.name}</span> to confirm
              </Label>
              <Input
                id="confirm-vault-name"
                value={typedName}
                onChange={(event) => setTypedName(event.target.value)}
                className="numeric h-8 text-xs"
                autoComplete="off"
                spellCheck={false}
                autoFocus
              />
            </div>
          ) : null}
        </div>

        {error !== undefined ? <ErrorNotice error={error} /> : null}

        <AlertDialogFooter>
          <AlertDialogCancel className="h-8 text-xs">Cancel</AlertDialogCancel>
          <Button
            size="sm"
            variant={deleteRemote ? 'destructive' : 'default'}
            disabled={busy || !canSubmit}
            onClick={() => void submit()}
          >
            {busy ? <Loader2 className="size-3 animate-spin" /> : null}
            {deleteRemote ? 'Delete everywhere' : 'Remove from this device'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
