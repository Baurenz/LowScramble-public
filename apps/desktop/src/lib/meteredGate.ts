import type { MachineBackupStatus, NetworkGateInfo } from '@lowscramble/ipc';

/**
 * The renderer's half of the metered-connection gate (daemon: `packages/daemon/src/networkGate.ts`).
 *
 * The daemon decides; this file only reads what it said. Pure, so the verdicts are tested without a
 * window.
 */

type MeteredHold = Extract<NonNullable<MachineBackupStatus['hold']>, { kind: 'metered' }>;

/** The metered hold that is asking a question right now, if any machine has one. */
export function pendingMeteredDecision(machines: readonly MachineBackupStatus[] | undefined): MeteredHold | undefined {
  for (const machine of machines ?? []) {
    const hold = machine.hold;
    if (hold?.kind === 'metered' && hold.needsDecision) return hold;
  }
  return undefined;
}

/** Any machine waiting for an unlimited connection, asked about or not. */
export function meteredHoldOf(machines: readonly MachineBackupStatus[] | undefined): MeteredHold | undefined {
  for (const machine of machines ?? []) {
    if (machine.hold?.kind === 'metered') return machine.hold;
  }
  return undefined;
}

const GIB = 1024 ** 3;

/** What "back up anyway" may spend. `undefined` is "no limit" and is said as such, never as 0. */
export const CAP_CHOICES: readonly { id: string; label: string; capBytes: number | undefined }[] = [
  { id: '1g', label: 'Up to 1 GB', capBytes: 1 * GIB },
  { id: '5g', label: 'Up to 5 GB', capBytes: 5 * GIB },
  { id: '20g', label: 'Up to 20 GB', capBytes: 20 * GIB },
  { id: 'none', label: 'No limit', capBytes: undefined },
];

export const DEFAULT_CAP_ID = '5g';

export function capBytesFor(id: string): number | undefined {
  return CAP_CHOICES.find((c) => c.id === id)?.capBytes;
}

/** "3 days" / "2 days 4 h" / "5 h" for the gap since an unlimited connection was last seen. */
export function describeGap(fromIso: string | undefined, now: number): string | undefined {
  if (fromIso === undefined) return undefined;
  const from = Date.parse(fromIso);
  if (!Number.isFinite(from) || from > now) return undefined;
  const hours = Math.floor((now - from) / 3_600_000);
  if (hours < 1) return 'less than an hour';
  if (hours < 48) return `${String(hours)} h`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0 ? `${String(days)} days` : `${String(days)} days ${String(rest)} h`;
}

/** The one-line reading of the connection, for a status row. */
export function describeNetwork(info: NetworkGateInfo | undefined): string {
  if (info === undefined) return 'Connection not read yet';
  const name = info.cost.network !== undefined ? ` “${info.cost.network}”` : '';
  switch (info.cost.kind) {
    case 'metered':
      return `Metered connection${name}`;
    case 'unmetered':
      return `Unlimited connection${name}`;
    case 'unknown':
      return 'Connection type unknown — backups are not held back';
  }
}
