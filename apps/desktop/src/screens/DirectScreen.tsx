import { useMemo, useState } from 'react';
import type {
  DirectFolderPairStatus,
  DirectTargetStatus,
  MachineBackupStatus,
} from '@lowscramble/ipc';
import { machineIsRecoverable } from '@/lib/ipcGuards';
import { HardDrive, Plus, Server, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Chip } from '@/components/primitives/Chip';
import { EmptyState } from '@/components/primitives/EmptyState';
import { Panel, SectionLabel } from '@/components/primitives/Panel';
import { TopBar } from '@/components/shell/TopBar';
import { MachineBackupControl } from '@/components/backup/MachineBackupControl';
import {
  RemoveMachineBackupDialog,
  SetUpMachineBackupDialog,
} from '@/components/backup/MachineBackupDialogs';
import { ThisDevicePanel } from '@/components/backup/ThisDevicePanel';
import { DirectTargetPanel } from '@/components/direct/DirectTargetPanel';
import {
  AddDirectFolderDialog,
  AddDirectTargetDialog,
  RemoveDirectFolderDialog,
  RemoveDirectTargetDialog,
} from '@/components/direct/DirectDialogs';
import { useAppStore } from '@/store/useAppStore';

/**
 * Every machine in the user's life, and what LowScramble does with each one.
 *
 * A machine here carries up to two independent things, and the screen keeps them independent:
 *
 * - **Folders sent to it over SSH** — one-way, no Scramble Cloud in the path, no daily allowance
 *   spent. There is no allowance machinery anywhere on those rows and that is deliberate rather than
 *   an omission; see `packages/core/src/direct/types.ts`.
 * - **Restore points** — the whole machine captured into a restic repository in Scramble Cloud,
 *   which very much does spend the allowance.
 *
 * **This device is first**, because it used to be missing entirely: the screen listed only SSH
 * targets, so the computer running the daemon — the one whose disks every action here applies to —
 * appeared nowhere at all.
 *
 * An earlier version pinned the two DJ libraries into their own section above the machine list,
 * which rendered every DJ folder twice on one screen: once pinned, once under homeserver. A folder
 * belongs in exactly one place, and that place is under the machine it is sent to.
 */
export function DirectScreen(): React.JSX.Element {
  const status = useAppStore((s) => s.status);

  const [addTargetOpen, setAddTargetOpen] = useState(false);
  const [setUpBackupOpen, setSetUpBackupOpen] = useState(false);
  const [addFolderTo, setAddFolderTo] = useState<DirectTargetStatus | undefined>(undefined);
  const [removeFolder, setRemoveFolder] = useState<
    { target: DirectTargetStatus; pair: DirectFolderPairStatus } | undefined
  >(undefined);
  const [removeTarget, setRemoveTarget] = useState<DirectTargetStatus | undefined>(undefined);
  const [removeBackup, setRemoveBackup] = useState<MachineBackupStatus | undefined>(undefined);

  const targets = useMemo(() => status?.directTargets ?? [], [status]);
  const machines = useMemo(() => status?.machineBackups ?? [], [status]);

  /*
   * Which machine a backup BELONGS to is read off the executor, never guessed from names:
   *
   *   `self`    — this device backs itself up. The rule.
   *   `mounted` — this daemon runs restic on behalf of another machine (the NAS: a DS220j cannot run
   *               a dedup engine, so homeserver does it and the snapshots carry the NAS's name). The
   *               owner is `executor.snapshotHost`, which is exactly what restic stamps into every
   *               snapshot, so it is the only name that will still be true after a restore.
   *
   * A `mounted` backup is folded into that machine's SSH panel when its owner name matches a target;
   * otherwise it gets its own panel rather than being dropped, because a machine with restore points
   * and no SSH folders is a perfectly ordinary configuration.
   */
  const { own, byTargetId, unattached } = useMemo(() => {
    const own: MachineBackupStatus[] = [];
    const byTargetId = new Map<string, MachineBackupStatus[]>();
    const unattached: MachineBackupStatus[] = [];

    for (const machine of machines) {
      const executor = machine.executor;
      if (executor.kind === 'self') {
        own.push(machine);
        continue;
      }
      const owner = executor.snapshotHost.toLowerCase();
      const target = targets.find((t) => t.displayName.toLowerCase() === owner);
      if (target === undefined) {
        unattached.push(machine);
        continue;
      }
      byTargetId.set(target.id, [...(byTargetId.get(target.id) ?? []), machine]);
    }
    return { own, byTargetId, unattached };
  }, [machines, targets]);

  return (
    <>
      <TopBar
        title="Backup & SSH sync"
        subtitle="This device's restore points, and the other machines its folders are sent to over SSH — no Scramble Cloud involved."
        actions={
          <Button size="xs" variant="secondary" onClick={() => setAddTargetOpen(true)}>
            <Plus className="size-3" /> Add machine
          </Button>
        }
      />

      <div className="space-y-6 p-6">
        <ThisDevicePanel
          machines={own}
          onSetUp={() => setSetUpBackupOpen(true)}
          onRemove={setRemoveBackup}
        />

        <section className="space-y-2.5">
          <SectionLabel>Folders sent to other machines (SSH)</SectionLabel>

          {targets.length === 0 && unattached.length === 0 ? (
            <Panel className="p-6">
              <EmptyState
                icon={Server}
                title="No other machines yet"
                body="Add a NAS or a home server you can already reach over SSH, and LowScramble will keep folders on it up to date — over Tailscale when you are away, over the LAN when you are home."
                action={
                  <Button size="sm" onClick={() => setAddTargetOpen(true)}>
                    <Plus className="size-3" /> Add machine
                  </Button>
                }
              />
            </Panel>
          ) : (
            <div className="space-y-3">
              {targets.map((target) => (
                <DirectTargetPanel
                  key={target.id}
                  target={target}
                  onRemoveFolder={(t, pair) => setRemoveFolder({ target: t, pair })}
                  footer={
                    <MachineFooter
                      machines={byTargetId.get(target.id) ?? []}
                      onRemove={setRemoveBackup}
                    />
                  }
                  actions={
                    <>
                      <Button size="xs" variant="ghost" onClick={() => setAddFolderTo(target)}>
                        <Plus className="size-3" /> Folder
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`Remove ${target.displayName}`}
                        title="Remove this machine"
                        onClick={() => setRemoveTarget(target)}
                      >
                        <Trash2 className="size-3" />
                      </Button>
                    </>
                  }
                />
              ))}

              {unattached.map((machine) => (
                <OwnedMachinePanel key={machine.id} machine={machine} onRemove={setRemoveBackup} />
              ))}
            </div>
          )}
        </section>
      </div>

      <AddDirectTargetDialog
        open={addTargetOpen}
        onOpenChange={setAddTargetOpen}
        onAdded={() => void useAppStore.getState().refresh()}
      />
      <SetUpMachineBackupDialog open={setUpBackupOpen} onOpenChange={setSetUpBackupOpen} />
      <AddDirectFolderDialog
        target={addFolderTo}
        onOpenChange={(open) => {
          if (!open) setAddFolderTo(undefined);
        }}
      />
      <RemoveDirectFolderDialog
        target={removeFolder}
        onOpenChange={(open) => {
          if (!open) setRemoveFolder(undefined);
        }}
      />
      <RemoveDirectTargetDialog
        target={removeTarget}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(undefined);
        }}
      />
      <RemoveMachineBackupDialog
        machine={removeBackup}
        onOpenChange={(open) => {
          if (!open) setRemoveBackup(undefined);
        }}
      />
    </>
  );
}

/**
 * What hangs under an SSH machine's folder list.
 *
 * When it has no restore points this says why there is no "Set up" button here rather than showing
 * one: a machine backs ITSELF up. Creating a backup from this window would create it on THIS
 * daemon, which would either be wrong (the reference install's files would route through this laptop, which is
 * exactly what Laurenz ruled out) or need a mount that only the other daemon has. The honest answer
 * is to point at the connection switcher.
 */
function MachineFooter({
  machines,
  onRemove,
}: {
  machines: MachineBackupStatus[];
  onRemove: (machine: MachineBackupStatus) => void;
}): React.JSX.Element {
  if (machines.length === 0) {
    return (
      <p className="border-line text-ink-3 border-t px-4 py-2.5 text-2xs leading-relaxed">
        No restore points here. A machine backs itself up — switch this window to that machine’s
        daemon to set them up, so its data goes to Scramble Cloud directly instead of through this
        one.
      </p>
    );
  }
  return (
    <>
      {machines.map((machine) => (
        <MachineBackupControl key={machine.id} machine={machine} onRemove={onRemove} />
      ))}
    </>
  );
}

/** A machine that has restore points but no SSH folders — e.g. a NAS captured by another daemon. */
function OwnedMachinePanel({
  machine,
  onRemove,
}: {
  machine: MachineBackupStatus;
  onRemove: (machine: MachineBackupStatus) => void;
}): React.JSX.Element {
  return (
    <Panel>
      <header className="flex items-center gap-3 px-4 py-2.5">
        <HardDrive className="text-ink-3 size-3.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-ink truncate text-xs font-medium">{machine.displayName}</p>
          <p className="numeric text-ink-3 truncate text-2xs">
            {machine.executor.kind === 'mounted'
              ? `${machine.executor.snapshotHost} · captured by ${machine.executedBy}`
              : machine.executedBy}
          </p>
        </div>
        <Chip tone="neutral">Restore points</Chip>
      </header>
      <MachineBackupControl
        machine={machine}
        // The shared predicate, for the same reason `ThisDevicePanel` uses it: what "not protected"
        // means is decided in exactly one place.
        defaultOpen={!machineIsRecoverable(machine)}
        onRemove={onRemove}
      />
    </Panel>
  );
}
