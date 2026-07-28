import { useEffect, useMemo, useState } from 'react';
import type { VaultMode } from '@lowscramble/core';
import type { VaultStatus } from '@lowscramble/ipc';
import {
  ArrowLeftRight,
  ArrowUp,
  Check,
  FolderPlus,
  Loader2,
  Lock,
  Plus,
  ShieldCheck,
  ShieldQuestion,
  Trash2,
  X,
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
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Chip } from '@/components/primitives/Chip';
import { ErrorNotice } from '@/components/primitives/ErrorNotice';
import { SecretField, TextField } from '@/components/primitives/Field';
import { Stepper } from '@/components/primitives/Stepper';
import { FolderBrowser } from '@/components/folders/FolderBrowser';
import { api } from '@/lib/api';
import { describeError, type DescribedError } from '@/lib/errors';
import { basename, normaliseRemoteSubpath } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/useAppStore';

/**
 * Add a folder — the flow this whole app exists for.
 *
 * Five steps, numbered, because they are genuinely ordered: a folder needs a vault, a direction
 * needs a folder, and the confirmation needs all of it. The one moment that matters is step 3: the
 * user chose two-way as their default and we respect that, but the consequence — *deleting a file
 * here deletes it in Scramble Cloud* — is stated plainly on the choice itself and again on the
 * review step. Stated, not shouted: no red panel, no scare icon, just the sentence.
 */

const STEPS = ['Vault', 'Folder', 'Direction', 'Options', 'Review'] as const;

/** Common noise, offered as one-click filters. The daemon adds its own OS/editor defaults on top. */
const EXCLUDE_PRESETS: { label: string; globs: string[] }[] = [
  { label: 'node_modules', globs: ['node_modules/**'] },
  { label: 'Git internals', globs: ['.git/**'] },
  { label: 'Build output', globs: ['dist/**', 'build/**', 'target/**', 'out/**'] },
  { label: 'Python caches', globs: ['__pycache__/**', '.venv/**'] },
  { label: 'Temporary files', globs: ['*.tmp', '*.swp', '*.part'] },
];

type VaultChoice = { kind: 'existing'; vaultId: string } | { kind: 'new' };

function vaultStateChip(vault: VaultStatus): React.JSX.Element {
  // Same branch as VaultPanel: a vault with no passphrase of ours was never locked, so calling it
  // "Unlocked" would imply a protection it does not have (ADR-0014).
  if (vault.encryption === 'scramble') {
    return (
      <Chip tone="ok" title="Encrypted end-to-end by Scramble Cloud. No separate passphrase.">
        Encrypted
      </Chip>
    );
  }
  switch (vault.state) {
    case 'unlocked':
      return <Chip tone="ok">Unlocked</Chip>;
    case 'locked':
      return (
        <Chip tone="warn">
          <Lock className="size-2.5" aria-hidden="true" /> Locked
        </Chip>
      );
    default:
      return (
        <Chip tone="offline">
          <ShieldQuestion className="size-2.5" aria-hidden="true" /> Key not on this device
        </Chip>
      );
  }
}

export function AddFolderDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const status = useAppStore((s) => s.status);
  const connection = useAppStore((s) => s.connection);
  const refresh = useAppStore((s) => s.refresh);

  const vaults = status?.vaults ?? [];
  const usable = vaults.filter((vault) => vault.state === 'unlocked');
  const local = connection?.info.mode !== 'tailscale';
  const hostLabel = status?.host ?? (local ? 'this device' : (connection?.info.host ?? 'the daemon'));

  const [step, setStep] = useState(0);
  const [choice, setChoice] = useState<VaultChoice>({ kind: 'new' });
  const [newVaultName, setNewVaultName] = useState('');
  const [newVaultPassphrase, setNewVaultPassphrase] = useState('');
  const [newVaultConfirm, setNewVaultConfirm] = useState('');
  // Default OFF (user, 2026-07-23 and again 2026-07-27; ADR-0014). Scramble already encrypts every
  // file end-to-end on upload, so our own layer is a genuine extra — and it costs a passphrase that
  // can be lost forever, plus a vault that no longer opens in Scramble's own apps. Opt in.
  const [extraEncryption, setExtraEncryption] = useState(false);
  const [encryptNames, setEncryptNames] = useState(false);
  const [localPath, setLocalPath] = useState('');
  const [mode, setMode] = useState<VaultMode>('sync');
  const [remoteSubpath, setRemoteSubpath] = useState('');
  const [remoteTouched, setRemoteTouched] = useState(false);
  const [excludes, setExcludes] = useState<string[]>([]);
  const [customExclude, setCustomExclude] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  // Fresh dialog every time — a half-finished wizard from last week is never what you meant.
  useEffect(() => {
    if (open) {
      const first = usable[0];
      setStep(0);
      setChoice(first === undefined ? { kind: 'new' } : { kind: 'existing', vaultId: first.id });
      setNewVaultName('');
      setNewVaultPassphrase('');
      setNewVaultConfirm('');
      setExtraEncryption(false);
      setEncryptNames(false);
      setLocalPath('');
      setMode(first?.folders[0]?.mode ?? 'sync');
      setRemoteSubpath('');
      setRemoteTouched(false);
      setExcludes([]);
      setCustomExclude('');
      setError(undefined);
      setSubmitting(false);
    }
    // `usable` changes identity on every status event; re-running the reset would wipe the form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // The remote name follows the folder name until the user says otherwise.
  useEffect(() => {
    if (!remoteTouched && localPath !== '') setRemoteSubpath(basename(localPath));
  }, [localPath, remoteTouched]);

  const selectedVault = useMemo(
    () => (choice.kind === 'existing' ? vaults.find((v) => v.id === choice.vaultId) : undefined),
    [choice, vaults],
  );

  const vaultLabel = choice.kind === 'new' ? newVaultName.trim() || 'New vault' : (selectedVault?.name ?? '');
  const cleanedRemote = normaliseRemoteSubpath(remoteSubpath);

  const stepValid = ((): boolean => {
    switch (step) {
      case 0:
        return choice.kind === 'existing'
          ? selectedVault !== undefined && selectedVault.state === 'unlocked'
          : newVaultName.trim() !== '' &&
            // A passphrase only gates the step when the user actually asked for that layer.
            (!extraEncryption ||
              (newVaultPassphrase.length >= 8 && newVaultPassphrase === newVaultConfirm));
      case 1:
        return localPath.trim() !== '';
      default:
        return true;
    }
  })();

  const toggleExcludes = (globs: string[]): void => {
    setExcludes((current) => {
      const allPresent = globs.every((glob) => current.includes(glob));
      return allPresent
        ? current.filter((glob) => !globs.includes(glob))
        : [...current, ...globs.filter((glob) => !current.includes(glob))];
    });
  };

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    setError(undefined);
    try {
      let vaultId: string;

      if (choice.kind === 'new') {
        // The daemon REJECTS a passphrase on a Scramble-only vault rather than ignoring it, so the
        // two fields have to travel together — never send one the user did not opt into.
        const created = await api.vaultCreate({
          name: newVaultName.trim(),
          defaultMode: mode,
          encryption: extraEncryption ? 'passphrase' : 'scramble',
          ...(extraEncryption
            ? {
                passphrase: newVaultPassphrase,
                crypt: {
                  filenameEncryption: encryptNames ? ('standard' as const) : ('off' as const),
                  directoryNameEncryption: encryptNames,
                },
              }
            : {}),
        });
        if (!created.ok || created.data === undefined) {
          setError(describeError(created.error));
          return;
        }
        vaultId = created.data.vault.id;
      } else {
        vaultId = choice.vaultId;
      }

      const added = await api.folderAdd({
        vaultId,
        localPath: localPath.trim(),
        mode,
        ...(cleanedRemote !== '' ? { remoteSubpath: cleanedRemote } : {}),
        ...(excludes.length > 0 ? { excludes } : {}),
      });

      if (!added.ok || added.data === undefined) {
        const described = describeError(added.error);
        setError(
          choice.kind === 'new'
            ? {
                ...described,
                hint: `The vault “${newVaultName.trim()}” was created and is still there. Only the folder failed — try adding it again from the dashboard.`,
              }
            : described,
        );
        return;
      }

      toast.success(`Added ${basename(localPath)} to ${vaultLabel}.`);
      onOpenChange(false);
      await refresh();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86vh] flex-col gap-0 p-0 sm:max-w-2xl">
        <DialogHeader className="border-line border-b px-5 py-4">
          <DialogTitle className="text-md">Add a folder</DialogTitle>
          <DialogDescription className="text-2xs">
            A folder pair maps one folder on {hostLabel} to a path inside an encrypted vault.
          </DialogDescription>
          <Stepper steps={STEPS} current={step} onJump={setStep} className="pt-2" />
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {/* ── 1 · Vault ─────────────────────────────────────────────────── */}
          {step === 0 ? (
            <div className="space-y-3">
              <p className="text-ink-2 text-xs">
                A vault is the unit of encryption: its own key, its own place in Scramble Cloud. Folders
                inside one vault share that key.
              </p>

              <div className="space-y-1.5">
                {vaults.map((vault) => {
                  const selectable = vault.state === 'unlocked';
                  const active = choice.kind === 'existing' && choice.vaultId === vault.id;
                  return (
                    <button
                      key={vault.id}
                      type="button"
                      disabled={!selectable}
                      onClick={() => setChoice({ kind: 'existing', vaultId: vault.id })}
                      className={cn(
                        'flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors',
                        active
                          ? 'border-signal/50 bg-signal-wash'
                          : selectable
                            ? 'border-line hover:bg-surface-2'
                            : 'border-line cursor-not-allowed opacity-55',
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'grid size-3.5 shrink-0 place-items-center rounded-full border',
                          active ? 'border-signal bg-signal' : 'border-line-strong',
                        )}
                      >
                        {active ? <Check className="text-signal-ink size-2.5" /> : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="text-ink block truncate text-xs font-medium">{vault.name}</span>
                        <span className="numeric text-ink-3 block truncate text-2xs">
                          {vault.scrambleRemotePath} · {vault.folders.length}{' '}
                          {vault.folders.length === 1 ? 'folder' : 'folders'}
                        </span>
                      </span>
                      {vaultStateChip(vault)}
                    </button>
                  );
                })}

                <button
                  type="button"
                  onClick={() => setChoice({ kind: 'new' })}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors',
                    choice.kind === 'new' ? 'border-signal/50 bg-signal-wash' : 'border-line hover:bg-surface-2',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'grid size-3.5 shrink-0 place-items-center rounded-full border',
                      choice.kind === 'new' ? 'border-signal bg-signal' : 'border-line-strong',
                    )}
                  >
                    {choice.kind === 'new' ? <Check className="text-signal-ink size-2.5" /> : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="text-ink flex items-center gap-1.5 text-xs font-medium">
                      <Plus className="size-3" aria-hidden="true" /> Create a new vault
                    </span>
                    <span className="text-ink-3 block text-2xs">
                      Its own place in Scramble Cloud, kept separate from every other vault.
                    </span>
                  </span>
                </button>
              </div>

              {choice.kind === 'new' ? (
                <div className="border-line bg-surface-2/50 space-y-3 rounded-lg border p-3">
                  <TextField
                    label="Vault name"
                    value={newVaultName}
                    onChange={setNewVaultName}
                    placeholder="Photos"
                    autoFocus
                  />
                  <div className="border-line bg-surface/40 rounded-md border p-2.5">
                    <div className="flex items-center gap-2">
                      <ShieldCheck className="text-state-ok size-3.5 shrink-0" aria-hidden="true" />
                      <span className="text-ink text-xs font-medium">
                        Already end-to-end encrypted
                      </span>
                    </div>
                    <p className="text-ink-3 mt-1 text-2xs leading-relaxed">
                      Scramble encrypts every file on this device before it is uploaded. Nobody at
                      Scramble — or anywhere else — can read it. Nothing more is needed.
                    </p>
                  </div>

                  <div className="border-line flex items-start justify-between gap-4 border-t pt-3">
                    <div className="min-w-0 flex-1">
                      <Label htmlFor="extra-encryption" className="text-ink text-xs font-medium">
                        Add my own encryption layer
                      </Label>
                      <p className="text-ink-3 mt-0.5 text-2xs leading-relaxed">
                        Optional. Wraps the vault a second time with a passphrase only this device
                        knows, so its contents are opaque to Scramble too.{' '}
                        <span className="text-state-warn">
                          Lose the passphrase and the files are gone for good
                        </span>{' '}
                        — there is no recovery — and the vault stops opening in Scramble's own apps.
                      </p>
                    </div>
                    <Switch
                      id="extra-encryption"
                      checked={extraEncryption}
                      onCheckedChange={setExtraEncryption}
                    />
                  </div>

                  {extraEncryption ? (
                    <div className="border-line space-y-3 border-t pt-3">
                      <SecretField
                        label="Vault passphrase"
                        value={newVaultPassphrase}
                        onChange={setNewVaultPassphrase}
                        placeholder="At least 8 characters"
                        hint="Stored in this device's keystore and sent to the daemon once. Write it down somewhere safe — nobody can recover the vault's contents without it, not Scramble and not us."
                      />
                      <SecretField
                        label="Repeat the passphrase"
                        value={newVaultConfirm}
                        onChange={setNewVaultConfirm}
                        {...(newVaultConfirm !== '' && newVaultConfirm !== newVaultPassphrase
                          ? {
                              hint: (
                                <span className="text-state-error">
                                  The two passphrases do not match.
                                </span>
                              ),
                            }
                          : {})}
                      />

                      <div className="flex items-start justify-between gap-4">
                        <div className="min-w-0 flex-1">
                          <Label htmlFor="encrypt-names" className="text-ink text-xs font-medium">
                            Also hide file &amp; folder names
                          </Label>
                          <p className="text-ink-3 mt-0.5 text-2xs leading-relaxed">
                            Encrypts the names too, not just the contents. Off by default.
                          </p>
                        </div>
                        <Switch
                          id="encrypt-names"
                          checked={encryptNames}
                          onCheckedChange={setEncryptNames}
                        />
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {vaults.length > 0 && usable.length === 0 ? (
                <p className="text-state-warn text-2xs">
                  Every existing vault is locked or missing its key on this device. Unlock one from the
                  dashboard, or create a new vault here.
                </p>
              ) : null}
            </div>
          ) : null}

          {/* ── 2 · Folder ────────────────────────────────────────────────── */}
          {step === 1 ? (
            <FolderBrowser
              value={localPath === '' ? undefined : localPath}
              onChange={setLocalPath}
              hostLabel={hostLabel}
              allowNativePicker={local}
            />
          ) : null}

          {/* ── 3 · Direction ─────────────────────────────────────────────── */}
          {step === 2 ? (
            <div className="space-y-3">
              <ModeChoice
                selected={mode === 'sync'}
                onSelect={() => setMode('sync')}
                icon={ArrowLeftRight}
                title="Two-way"
                tagline="Changes flow in both directions. This is the default."
                points={[
                  'An edit on either side reaches the other on the next run.',
                  'A file you delete in this folder is deleted in Scramble Cloud too — and a file deleted in the cloud disappears here.',
                  'The first run establishes a baseline before anything is compared or removed.',
                ]}
              />
              <ModeChoice
                selected={mode === 'backup'}
                onSelect={() => setMode('backup')}
                icon={ArrowUp}
                title="Backup"
                tagline="One way: this folder to the cloud."
                points={[
                  'Changes here are uploaded. Changes made in the cloud are never brought back.',
                  'Deleting a file here moves the cloud copy into the vault’s trash folder instead of removing it.',
                  'Nothing on this device is ever deleted by a backup run.',
                ]}
              />
              <p className="text-ink-3 text-2xs">
                Each folder keeps its own direction. You can change it later without re-adding the folder.
              </p>
            </div>
          ) : null}

          {/* ── 4 · Options ───────────────────────────────────────────────── */}
          {step === 3 ? (
            <div className="space-y-4">
              <TextField
                label="Where it lands in the vault"
                value={remoteSubpath}
                mono
                onChange={(next) => {
                  setRemoteTouched(true);
                  setRemoteSubpath(next);
                }}
                placeholder={basename(localPath)}
                hint={
                  <>
                    Path inside <span className="numeric">{vaultLabel}</span>. Leave blank to use the vault
                    root.
                  </>
                }
              />

              <div className="space-y-2">
                <p className="text-ink text-xs font-medium">Skip these</p>
                <div className="flex flex-wrap gap-1.5">
                  {EXCLUDE_PRESETS.map((preset) => {
                    const on = preset.globs.every((glob) => excludes.includes(glob));
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        aria-pressed={on}
                        onClick={() => toggleExcludes(preset.globs)}
                        className={cn(
                          'rounded-sm border px-2 py-1 text-2xs transition-colors',
                          on
                            ? 'border-signal/50 bg-signal-wash text-signal'
                            : 'border-line text-ink-2 hover:bg-surface-2',
                        )}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-2">
                  <Input
                    value={customExclude}
                    onChange={(event) => setCustomExclude(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && customExclude.trim() !== '') {
                        event.preventDefault();
                        setExcludes((current) =>
                          current.includes(customExclude.trim()) ? current : [...current, customExclude.trim()],
                        );
                        setCustomExclude('');
                      }
                    }}
                    placeholder="Add a pattern, e.g. *.iso or cache/**"
                    className="numeric h-7 text-xs"
                    aria-label="Exclude pattern"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={customExclude.trim() === ''}
                    onClick={() => {
                      setExcludes((current) =>
                        current.includes(customExclude.trim()) ? current : [...current, customExclude.trim()],
                      );
                      setCustomExclude('');
                    }}
                  >
                    Add
                  </Button>
                </div>

                {excludes.length > 0 ? (
                  <ul className="flex flex-wrap gap-1.5 pt-1">
                    {excludes.map((glob) => (
                      <li key={glob}>
                        <span className="border-line bg-surface-2 numeric inline-flex items-center gap-1 rounded-sm border px-1.5 py-px text-2xs">
                          {glob}
                          <button
                            type="button"
                            onClick={() => setExcludes((current) => current.filter((g) => g !== glob))}
                            className="text-ink-3 hover:text-state-error transition-colors"
                            aria-label={`Stop excluding ${glob}`}
                          >
                            <X className="size-2.5" />
                          </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}

                <p className="text-ink-3 text-2xs">
                  The daemon always skips OS and editor droppings (<span className="numeric">.DS_Store</span>,{' '}
                  <span className="numeric">Thumbs.db</span>, recycle bins) on top of whatever you list here.
                </p>
              </div>
            </div>
          ) : null}

          {/* ── 5 · Review ────────────────────────────────────────────────── */}
          {step === 4 ? (
            <div className="space-y-3">
              <dl className="border-line divide-line divide-y rounded-lg border">
                <ReviewRow label="Vault">
                  {vaultLabel}
                  {choice.kind === 'new' ? <Chip className="ml-2">will be created</Chip> : null}
                </ReviewRow>
                <ReviewRow label={`Folder on ${hostLabel}`}>{localPath}</ReviewRow>
                <ReviewRow label="Lands in">
                  {vaultLabel}/{cleanedRemote}
                </ReviewRow>
                <ReviewRow label="Direction">
                  {mode === 'sync' ? 'Two-way' : 'Backup, one way to the cloud'}
                </ReviewRow>
                <ReviewRow label="Skipping">
                  {excludes.length === 0 ? 'Nothing beyond the daemon defaults' : excludes.join('  ')}
                </ReviewRow>
              </dl>

              {mode === 'sync' ? (
                <div className="border-state-warn/30 bg-state-warn/8 rounded-lg border p-3">
                  <p className="text-ink text-xs font-medium">Deletions travel both ways</p>
                  <p className="text-ink-2 mt-1 text-2xs leading-relaxed">
                    Once this folder is syncing, deleting a file in{' '}
                    <span className="numeric">{basename(localPath)}</span> also deletes it in Scramble Cloud,
                    and vice versa. If you want deleted files kept in the cloud, go back and choose Backup —
                    it moves them to the vault’s trash instead.
                  </p>
                </div>
              ) : null}

              <p className="text-ink-3 text-2xs">
                Nothing transfers yet. The first run starts when you sync this folder, or at the next
                scheduled run.
              </p>

              {error !== undefined ? <ErrorNotice error={error} /> : null}
            </div>
          ) : null}
        </div>

        <DialogFooter className="border-line flex-row items-center justify-between gap-2 border-t px-5 py-3">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => (step === 0 ? onOpenChange(false) : setStep((s) => s - 1))}
            disabled={submitting}
          >
            {step === 0 ? 'Cancel' : 'Back'}
          </Button>

          {step < STEPS.length - 1 ? (
            <Button size="sm" disabled={!stepValid} onClick={() => setStep((s) => s + 1)}>
              Continue
            </Button>
          ) : (
            <Button size="sm" disabled={submitting} onClick={() => void submit()}>
              {submitting ? (
                <>
                  <Loader2 className="size-3 animate-spin" /> Adding…
                </>
              ) : (
                <>
                  <FolderPlus className="size-3" /> Add folder
                </>
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReviewRow({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex items-baseline gap-4 px-3 py-2">
      <dt className="text-ink-3 w-28 shrink-0 text-2xs">{label}</dt>
      <dd className="numeric selectable text-ink min-w-0 flex-1 text-xs break-words">{children}</dd>
    </div>
  );
}

function ModeChoice({
  selected,
  onSelect,
  icon: Icon,
  title,
  tagline,
  points,
}: {
  selected: boolean;
  onSelect: () => void;
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  tagline: string;
  points: string[];
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        'block w-full rounded-lg border p-3 text-left transition-colors',
        selected ? 'border-signal/50 bg-signal-wash' : 'border-line hover:bg-surface-2',
      )}
    >
      <span className="flex items-center gap-2">
        <Icon className={cn('size-3.5', selected ? 'text-signal' : 'text-ink-3')} aria-hidden="true" />
        <span className="text-ink text-xs font-semibold">{title}</span>
        <span className="text-ink-3 text-2xs">{tagline}</span>
      </span>
      <ul className="mt-2 space-y-1 pl-5.5">
        {points.map((point) => (
          <li key={point} className="text-ink-2 relative text-2xs leading-relaxed">
            <span aria-hidden="true" className="bg-ink-3 absolute -left-3 top-[0.55em] size-1 rounded-full" />
            {point}
          </li>
        ))}
      </ul>
    </button>
  );
}

/** Exported so the dashboard's empty state can reuse the same icon in its call to action. */
export const AddFolderIcon = FolderPlus;
export const RemoveIcon = Trash2;
