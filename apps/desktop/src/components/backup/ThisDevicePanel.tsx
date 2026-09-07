import type {
  MachineBackupStatus,
} from '@lowscramble/ipc';
import { machineIsRecoverable } from '@/lib/ipcGuards';
import { Monitor, ShieldPlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Chip } from '@/components/primitives/Chip';
import { Panel } from '@/components/primitives/Panel';
import { MachineBackupControl } from '@/components/backup/MachineBackupControl';
import { useAppStore } from '@/store/useAppStore';

/**
 * The machine you are driving, as a machine.
 *
 * It sits at the top of "My machines" because it was the one machine missing from that screen:
 * the list showed only SSH targets, so the computer actually running the daemon — the one whose
 * disks every action here applies to — appeared nowhere. Laurenz called this out by name.
 *
 * It is not a `DirectTargetPanel` with a different icon. A direct target is somewhere folders are
 * *sent*; this device is where they are sent *from*, so it has no folder list and never will. What
 * it does have is the one thing a whole machine can carry that a folder cannot: restore points.
 */
export function ThisDevicePanel({
  machines,
  onSetUp,
  onRemove,
}: {
  /** Every backup this daemon runs for ITSELF. Usually one; more than one is legal (two partitions). */
  machines: MachineBackupStatus[];
  onSetUp: () => void;
  onRemove: (machine: MachineBackupStatus) => void;
}): React.JSX.Element {
  const status = useAppStore((s) => s.status);

  return (
    <Panel>
      <header className="flex items-center gap-3 px-4 py-2.5">
        <Monitor className="text-ink-3 size-3.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-ink truncate text-xs font-medium">{status?.host ?? 'This device'}</p>
          <p className="numeric text-ink-3 truncate text-2xs">
            {status?.platform ?? 'unknown platform'} · the daemon this window is driving
          </p>
        </div>
        <Chip tone="neutral">This device</Chip>
        {machines.length > 0 ? (
          <Button size="xs" variant="ghost" onClick={onSetUp}>
            <ShieldPlus className="size-3" /> Add
          </Button>
        ) : null}
      </header>

      {machines.length === 0 ? (
        <div className="border-line flex items-start gap-3 border-t px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <p className="text-ink text-xs font-medium">No restore points for this machine</p>
            <p className="text-ink-3 mt-0.5 text-2xs leading-relaxed">
              Folder syncing keeps the folders you chose. It does not put this machine back after a
              dead disk — nothing here captures Windows itself, its settings or its installed
              programs. Restore points do.
            </p>
          </div>
          <Button size="xs" onClick={onSetUp}>
            <ShieldPlus className="size-3" /> Set up
          </Button>
        </div>
      ) : (
        machines.map((machine) => (
          <MachineBackupControl
            key={machine.id}
            machine={machine}
            // Opened by default while nothing is restorable: the panel is where the gap to safety is
            // spelled out, and a collapsed red line is easy to scroll past on the very screen it
            // most needs to be read. Through the shared predicate, never a field comparison of its
            // own — one call site reading `protection` directly is one that can drift from the red.
            defaultOpen={!machineIsRecoverable(machine)}
            onRemove={onRemove}
          />
        ))
      )}
    </Panel>
  );
}
