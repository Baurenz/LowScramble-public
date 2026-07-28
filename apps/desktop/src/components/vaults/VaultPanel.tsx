import type { FolderPairStatus, VaultStatus } from '@lowscramble/ipc';
import {
  KeyRound,
  Lock,
  LockOpen,
  MoreHorizontal,
  Play,
  Settings2,
  ShieldCheck,
  ShieldQuestion,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Chip } from '@/components/primitives/Chip';
import { Led } from '@/components/primitives/Led';
import { Panel } from '@/components/primitives/Panel';
import { FolderRow, NoFoldersRow } from '@/components/vaults/FolderRow';
import { api } from '@/lib/api';
import { errorLine } from '@/lib/errors';
import { formatAbsolute, formatRelative } from '@/lib/format';
import { effectivePair, useAppStore, vaultTone } from '@/store/useAppStore';

/**
 * A vault, drawn as a labelled cartridge: coloured spine on the left, header plate, then its
 * folder rows separated by hairlines. The spine is what makes a column of vaults scannable at a
 * glance — you read the edge, not the text.
 */
export function VaultPanel({
  vault,
  onAddFolder,
  onUnlock,
  onSettings,
  onDelete,
  onEditFolder,
  onRemoveFolder,
  onReviewFolder,
}: {
  vault: VaultStatus;
  onAddFolder: () => void;
  onUnlock: (vault: VaultStatus) => void;
  onSettings: (vault: VaultStatus) => void;
  onDelete: (vault: VaultStatus) => void;
  onEditFolder: (vault: VaultStatus, pair: FolderPairStatus) => void;
  onRemoveFolder: (vault: VaultStatus, pair: FolderPairStatus) => void;
  /** Open the upload-allowance decision for a held pair. */
  onReviewFolder: (vault: VaultStatus, pair: FolderPairStatus) => void;
}): React.JSX.Element {
  const progress = useAppStore((s) => s.progress);
  const overrides = useAppStore((s) => s.overrides);
  const paused = useAppStore((s) => s.paused);

  const tone = vaultTone(vault, progress);
  const locked = vault.state !== 'unlocked';
  /**
   * Suppress the vault's "last run" footer while any folder is held.
   *
   * A declined run *is* a failed `lastSync`, so the footer read "Last run failed 17 min ago · This
   * would upload 123 GB…" directly beneath a row that correctly said "Waiting on you — nothing has
   * run." Two lines, same event, opposite meanings. The row's own line is the specific truth; the
   * vault footer is a summary, and a summary that contradicts the thing it summarises is worse than
   * no summary.
   */
  const anyHeld = vault.folders.some((folder) => folder.hold !== undefined);

  const syncVault = async (): Promise<void> => {
    const res = await api.syncNow(vault.id);
    if (!res.ok) toast.error(errorLine(res.error));
  };

  return (
    <Panel spine={tone}>
      {/* ── header plate ──────────────────────────────────────────────────── */}
      <div className="border-line flex items-center gap-3 border-b py-2.5 pr-3 pl-4">
        <Led tone={tone} size={8} />

        <div className="min-w-0 flex-1">
          <h3 className="text-ink truncate text-xs font-semibold">{vault.name}</h3>
          <p className="numeric text-ink-3 truncate text-2xs" title={vault.scrambleRemotePath}>
            {vault.scrambleRemotePath}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {vault.totalConflicts > 0 ? (
            <Chip tone="error">
              {vault.totalConflicts} {vault.totalConflicts === 1 ? 'conflict' : 'conflicts'}
            </Chip>
          ) : null}

          {vault.encryption === 'scramble' ? (
            // Never "Unlocked" for a vault with no passphrase — the word implies there was
            // something to unlock, and would quietly overstate what protects it (ADR-0014).
            <Chip
              tone="ok"
              title="Encrypted end-to-end by Scramble Cloud. No separate passphrase, nothing to unlock."
            >
              <ShieldCheck className="size-2.5" aria-hidden="true" /> Encrypted
            </Chip>
          ) : vault.state === 'unlocked' ? (
            <Chip tone="ok" title="Your own encryption layer is active on this device.">
              <LockOpen className="size-2.5" aria-hidden="true" /> Unlocked
            </Chip>
          ) : vault.state === 'locked' ? (
            <Chip tone="warn">
              <Lock className="size-2.5" aria-hidden="true" /> Locked
            </Chip>
          ) : (
            <Chip tone="offline" title="This device does not hold this vault's key, so its contents cannot be read here.">
              <ShieldQuestion className="size-2.5" aria-hidden="true" /> Key not on this device
            </Chip>
          )}

          {vault.state === 'locked' ? (
            <Button size="xs" variant="secondary" onClick={() => onUnlock(vault)}>
              <KeyRound className="size-3" /> Unlock
            </Button>
          ) : (
            <Button
              size="xs"
              variant="ghost"
              disabled={locked || paused || vault.folders.length === 0}
              onClick={() => void syncVault()}
              title={paused ? 'Syncing is paused on this device' : 'Sync every folder in this vault'}
            >
              <Play className="size-3" /> Sync vault
            </Button>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-xs" variant="ghost" aria-label={`More actions for ${vault.name}`}>
                <MoreHorizontal className="size-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem onSelect={onAddFolder} disabled={locked}>
                <Play className="size-3" /> Add a folder here
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onSettings(vault)}>
                <Settings2 className="size-3" /> Vault settings
              </DropdownMenuItem>
              {vault.state === 'unlocked' && vault.encryption === 'passphrase' ? (
                <DropdownMenuItem
                  onSelect={() => {
                    void (async () => {
                      const res = await api.vaultLock(vault.id);
                      if (!res.ok) toast.error(errorLine(res.error));
                      else toast.success(`${vault.name} locked.`);
                    })();
                  }}
                >
                  <Lock className="size-3" /> Lock vault
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => onDelete(vault)}>
                <Trash2 className="size-3" /> Delete vault…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* ── folder rows ───────────────────────────────────────────────────── */}
      {vault.folders.length === 0 ? (
        <NoFoldersRow onAdd={onAddFolder} />
      ) : (
        <ul className="divide-line divide-y">
          {vault.folders.map((raw) => {
            const { pair, live, queued } = effectivePair(vault.id, raw, overrides, progress);
            return (
              <li key={pair.pairId}>
                <FolderRow
                  vault={vault}
                  pair={pair}
                  live={live}
                  queued={queued}
                  onEdit={(p) => onEditFolder(vault, p)}
                  onRemove={(p) => onRemoveFolder(vault, p)}
                  onReview={(p) => onReviewFolder(vault, p)}
                />
              </li>
            );
          })}
        </ul>
      )}

      {/* ── footer: the vault's own last word ─────────────────────────────── */}
      {vault.lastSync !== undefined && !anyHeld ? (
        <div className="border-line bg-surface-2/40 border-t px-4 py-1.5">
          <p
            className="text-ink-3 truncate text-2xs"
            title={formatAbsolute(vault.lastSync.at)}
          >
            {vault.lastSync.ok ? 'Last run' : 'Last run failed'} {formatRelative(vault.lastSync.at)} ·{' '}
            {vault.lastSync.summary}
          </p>
        </div>
      ) : null}
    </Panel>
  );
}
