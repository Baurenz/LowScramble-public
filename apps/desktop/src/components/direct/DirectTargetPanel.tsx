import type { DirectFolderPairStatus, DirectTargetStatus } from '@lowscramble/ipc';
import { HardDrive } from 'lucide-react';
import { Chip } from '@/components/primitives/Chip';
import { Panel } from '@/components/primitives/Panel';
import { DirectFolderRow } from '@/components/direct/DirectFolderRow';
import { pairKey, useAppStore } from '@/store/useAppStore';

/**
 * One machine and the folders sent to it.
 *
 * Shared by the Dashboard and the "Backup & SSH sync" screen rather than duplicated, because the Dashboard
 * calls itself "the whole system in one view" and was silently lying: it rendered `status.vaults`
 * only, so a 127 GB transfer to the NAS ran with no trace of it anywhere on the home screen — the
 * throughput readout even excluded its bytes. Two copies of this markup would let them drift apart
 * again, one screen at a time.
 *
 * `actions` and `footer` are the only differences between the two callers: the machines screen owns
 * the machine (add a folder, remove it) and hangs its restore-point control underneath, the
 * Dashboard only shows it.
 */
export function DirectTargetPanel({
  target,
  actions,
  footer,
  onRemoveFolder,
}: {
  target: DirectTargetStatus;
  actions?: React.ReactNode;
  /** Rendered after the folder list — the machines screen puts the restore-point control here. */
  footer?: React.ReactNode;
  onRemoveFolder: (target: DirectTargetStatus, pair: DirectFolderPairStatus) => void;
}): React.JSX.Element {
  const progress = useAppStore((s) => s.progress);
  const overrides = useAppStore((s) => s.overrides);

  return (
    <Panel>
      <header className="border-line flex items-center gap-3 border-b px-4 py-2.5">
        <HardDrive className="text-ink-3 size-3.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-ink truncate text-xs font-medium">{target.displayName}</p>
          <p className="numeric text-ink-3 truncate text-2xs">
            {target.sshUser}@{target.host}
            {target.port !== undefined ? `:${String(target.port)}` : ''}
          </p>
        </div>
        <Chip tone="neutral">SSH</Chip>
        {actions}
      </header>

      {target.folders.length === 0 ? (
        <p className="text-ink-3 px-4 py-4 text-xs">No folders sent to this machine yet.</p>
      ) : (
        <div className="divide-line divide-y">
          {target.folders.map((pair) => {
            const key = pairKey(target.id, pair.pairId);
            const override = overrides[key];
            return (
              <DirectFolderRow
                key={pair.pairId}
                target={target}
                pair={override?.enabled === undefined ? pair : { ...pair, enabled: override.enabled }}
                live={progress[key] ?? pair.progress}
                queued={override?.queued === true}
                onRemove={(p) => onRemoveFolder(target, p)}
              />
            );
          })}
        </div>
      )}

      {footer}
    </Panel>
  );
}
