import type { MachineBackupProgressInfo, MachineBackupStatus } from '@lowscramble/ipc';
import { machineIsRecoverable } from '@/lib/ipcGuards';
import { Led } from '@/components/primitives/Led';
import { Panel } from '@/components/primitives/Panel';
import { formatBytes, formatRelative } from '@/lib/format';
import { proofLine } from '@/lib/proofLine';
import { isActiveBackupPhase, machineTone, useAppStore } from '@/store/useAppStore';

/**
 * One machine-backup row, compact — the Dashboard's answer to "is my machine backup okay",
 * without repeating the full detail `MachineBackupControl` already gives on "Backup & SSH sync".
 *
 * Same tone/recoverability rules as that screen (`machineTone`, `machineIsRecoverable`) so the two
 * views can never disagree about whether a machine is protected — only how much they say about it.
 */
export function MachineBackupSummaryCard({
  machines,
  onManage,
}: {
  machines: MachineBackupStatus[];
  onManage: () => void;
}): React.JSX.Element {
  return (
    <Panel>
      {machines.map((machine, i) => (
        <MachineBackupSummaryRow
          key={machine.id}
          machine={machine}
          bordered={i > 0}
          onClick={onManage}
        />
      ))}
    </Panel>
  );
}

function MachineBackupSummaryRow({
  machine,
  bordered,
  onClick,
}: {
  machine: MachineBackupStatus;
  bordered: boolean;
  onClick: () => void;
}): React.JSX.Element {
  const live = useAppStore((s) => s.backupProgress[machine.id]);
  const tone = machineTone(machine, live, false);
  const recoverable = machineIsRecoverable(machine);

  return (
    <button
      type="button"
      onClick={onClick}
      className={
        'hover:bg-surface-2/60 flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors' +
        (bordered ? ' border-line border-t' : '')
      }
    >
      <Led tone={tone} pulse={isActiveBackupPhase(live?.phase)} size={8} />
      <div className="min-w-0 flex-1">
        <p className="text-ink truncate text-xs font-medium">{machine.displayName}</p>
        <p className={'truncate text-2xs ' + (recoverable ? 'text-ink-3' : 'text-state-error')}>
          {machineSummaryLine(machine, live)}
        </p>
        {recoverable ? <ProofText machine={machine} /> : null}
      </div>
    </button>
  );
}

function machineSummaryLine(
  machine: MachineBackupStatus,
  live: MachineBackupProgressInfo | undefined,
): string {
  if (isActiveBackupPhase(live?.phase)) {
    return live?.phase === 'scanning'
      ? 'Reading the repository…'
      : `Uploading · ${formatBytes(live?.bytesDone)} walked`;
  }
  if (!machineIsRecoverable(machine)) return 'No restore point yet — cannot be recovered';
  if (machine.hold?.kind === 'error') return 'Last attempt failed';
  if (machine.hold?.kind === 'waiting-for-quota') return "Waiting for today's upload allowance";
  if (machine.hold?.kind === 'metered') return 'Waiting for an unlimited connection';
  if (machine.hold?.kind === 'paused' || !machine.enabled) return 'Paused';
  if (machine.latestRestorePoint !== undefined) {
    return `Last restore point ${formatRelative(machine.latestRestorePoint.at)}`;
  }
  return 'Protected';
}

const PROOF_TEXT_TONE = {
  ok: 'text-state-ok',
  warn: 'text-state-warn',
  error: 'text-state-error',
  idle: 'text-ink-3',
} as const;

function ProofText({ machine }: { machine: MachineBackupStatus }): React.JSX.Element {
  const line = proofLine(machine);
  return (
    <p className={'truncate text-2xs ' + PROOF_TEXT_TONE[line.tone]} title={line.detail}>
      {line.text}
    </p>
  );
}
