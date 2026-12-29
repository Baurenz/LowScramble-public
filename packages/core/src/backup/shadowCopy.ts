/**
 * Did Windows drop the shadow copy a machine backup was reading from?
 *
 * restic with `--use-fs-snapshot` reads the whole drive from one VSS copy for hours. If Windows
 * runs out of room for that copy it aborts it, everything not read yet becomes unreadable, and
 * restic still commits a snapshot and exits 3, the same code a healthy run ends with over a few
 * placeholder files. Found live 2026-12-28: 250 GB missing from a restore point that counted as
 * good, after which retention could push the last complete one off the list.
 *
 * What tells the two apart is the System event log (provider `volsnap`), read by event ID only: the
 * texts are localised. Everything here is pure; the daemon does the spawning.
 */

import type { ResticBackupOutcome } from './ResticRunner.js';
import type { BackupRetention, MachineBackup, MachineBackupRun, MachineRetentionOutcome } from './types.js';

/** `unknown` = nobody could tell: the run stays as restic reported it, but nothing is pruned after it. */
export type ShadowCopyState = 'intact' | 'lost' | 'unknown';

export interface ShadowCopyVerdict {
  state: ShadowCopyState;
  /** The volsnap event ids found on the volumes the run read, for the log. */
  eventIds: number[];
}

/**
 * volsnap events whose text says the volume's shadow copies "were aborted" or "were deleted".
 * Meanings from Windows' own message table for the provider (Windows 10 1809).
 */
const LOST_EVENT_IDS: ReadonlySet<number> = new Set([
  14, // IO failure on the storage volume
  15, // insufficient paged heap
  16, // the storage volume was force dismounted
  20, // failed free space computation
  25, // the storage could not grow in time
  27, // during detection: a critical control file could not be opened
  29, // during detection
  32, // the storage volume was not present
  35, // the storage failed to grow
  36, // the storage could not grow due to a user imposed limit
  40, // the storage volume was dismounted
  59, // the storage volume was not present in time during a previous session
  60, // the storage volume was taken offline
  96, // an error when disabling BypassIO
]);

/*
 * Every other volsnap event on a volume the run read is `unknown`: no failure, no pruning. There is
 * no list of harmless ones, because no text in the table proves the run's own copy untouched. Known:
 *  - 13, 24, 38: the storage could not grow; the copies are only "at risk of being deleted".
 *  - 33, 58, 95: the OLDEST copy of the volume was deleted. The run's own copy is the newest one when
 *    the run starts, so it is only hit once every older one is gone, and the event does not say how
 *    many were left. Calling that a loss would fail healthy nights (33 is routine: 13 times in 14
 *    days on the machine above); calling it intact would be a guess.
 *  - 1 to 10, 23, 28, 67 and the like: a copy could not be created. It may have been this run's.
 */

/** Written for a person. An alert mail cuts it at 500 characters. */
export const SHADOW_COPY_LOST_MESSAGE =
  'Windows dropped the shadow copy this backup was reading from before it was finished, usually ' +
  'because there was no room left for it. This restore point is missing files, so it does not count ' +
  'as a good one. Your older restore points are kept. Give Windows more space for shadow copies ' +
  '(System Protection settings) or free up space on the drive. The backup tries again by itself.';

/**
 * The PowerShell script that lists the volsnap events between two moments (epoch ms).
 *
 * The two timestamps are the only thing that varies; nothing a user typed gets in. It uses the .NET
 * reader rather than `Get-WinEvent`, which throws when nothing matches and renders every localised
 * text. The provider is compared in PowerShell because its spelling varies (`volsnap`, `Volsnap`)
 * and `-eq` ignores case where XPath does not. `oldest` shows whether the log still covers the run.
 */
export function shadowCopyScript(from: number, to: number): string {
  const window =
    `*[System[TimeCreated[@SystemTime>='${new Date(from).toISOString()}' ` +
    `and @SystemTime<='${new Date(to).toISOString()}']]]`;
  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
function Open-SystemLog([string]$xpath) {
  $type = [System.Diagnostics.Eventing.Reader.PathType]::LogName
  $query = New-Object System.Diagnostics.Eventing.Reader.EventLogQuery('System', $type, $xpath)
  New-Object System.Diagnostics.Eventing.Reader.EventLogReader($query)
}
try {
  $oldest = (Open-SystemLog '*').ReadEvent().TimeCreated.ToUniversalTime().ToString('o')
  $reader = Open-SystemLog "${window}"
  $events = @()
  while ($null -ne ($e = $reader.ReadEvent())) {
    if ($e.ProviderName -eq 'volsnap') {
      $strings = @($e.Properties | ForEach-Object { $_.Value } | Where-Object { $_ -is [string] })
      $events += [pscustomobject]@{ id = [int]$e.Id; strings = $strings }
    }
  }
  [pscustomobject]@{ oldest = $oldest; events = $events } | ConvertTo-Json -Compress -Depth 4
} catch {
  '{"error":true}'
}
`;
}

interface ShadowCopyEvent {
  id: number;
  strings: string[];
}

function parseEvents(stdout: string): { oldest: number; events: ShadowCopyEvent[] } | undefined {
  // The script prints one JSON line; PowerShell may add noise lines (progress, CLIXML) around it.
  const line = stdout.split(/\r?\n/).find((l) => l.trim().startsWith('{'));
  if (line === undefined) return undefined;
  try {
    const raw = JSON.parse(line) as { oldest?: unknown; events?: unknown };
    const oldest = typeof raw.oldest === 'string' ? Date.parse(raw.oldest) : NaN;
    if (Number.isNaN(oldest) || !Array.isArray(raw.events)) return undefined;
    const events: ShadowCopyEvent[] = [];
    for (const entry of raw.events as Array<{ id?: unknown; strings?: unknown } | null>) {
      if (typeof entry?.id !== 'number') return undefined;
      const strings = Array.isArray(entry.strings) ? entry.strings : [];
      events.push({ id: entry.id, strings: strings.filter((s): s is string => typeof s === 'string') });
    }
    return { oldest, events };
  } catch {
    return undefined;
  }
}

/** `C:/Users` → `C`. */
const driveLetter = (path: string): string | undefined => /^([A-Za-z]):/.exec(path)?.[1]?.toUpperCase();

/**
 * The volume an event is about: every text names the copied volume first and the storage volume after
 * it. On real Windows the strings are the copy's own device, then `C:` (or a path without a letter).
 */
const copiedVolume = (strings: readonly string[]): string | undefined =>
  strings.find((s) => /^([A-Za-z]:|\\)/.test(s) && !/HarddiskVolumeShadowCopy\d+\\?$/i.test(s));

/** What the script's output says about the copies of the volumes this run read. */
export function classifyShadowCopyEvents(
  stdout: string,
  run: { startedAt: number; sourcePaths: readonly string[] },
): ShadowCopyVerdict {
  const log = parseEvents(stdout);
  if (log === undefined) return { state: 'unknown', eventIds: [] };
  const sources = new Set(run.sourcePaths.map(driveLetter));
  const ids = log.events
    .filter((event) => {
      // Without a letter, on either side, it cannot be ruled out: it can be mounted in a folder.
      const letter = driveLetter(copiedVolume(event.strings) ?? '');
      return letter === undefined || sources.has(letter) || sources.has(undefined);
    })
    .map((event) => event.id);
  const eventIds = [...new Set(ids)];
  if (ids.some((id) => LOST_EVENT_IDS.has(id))) return { state: 'lost', eventIds };
  // A log that was cleared or has wrapped since the run began cannot prove that nothing happened.
  return { state: ids.length > 0 || log.oldest > run.startedAt ? 'unknown' : 'intact', eventIds };
}

/**
 * The outcome everything downstream works from. A lost copy makes it a failure that keeps its
 * snapshot id: restic did commit that snapshot, and the files in it are real.
 */
export function applyShadowCopyState(outcome: ResticBackupOutcome, state: ShadowCopyState): ResticBackupOutcome {
  return state === 'lost' ? { ...outcome, ok: false, message: SHADOW_COPY_LOST_MESSAGE } : outcome;
}

/**
 * Whether old restore points may be pruned after this run: only after one that committed a good
 * snapshot, left no missing disk out (only the OLDER snapshots still hold that disk's files), and
 * whose shadow copy is not in doubt.
 */
export function mayApplyRetention(input: {
  outcome: Pick<ResticBackupOutcome, 'ok' | 'snapshotId'>;
  skippedMounts?: readonly string[];
  shadowCopy: ShadowCopyState;
}): boolean {
  return (
    input.outcome.ok &&
    input.outcome.snapshotId !== undefined &&
    input.skippedMounts === undefined &&
    input.shadowCopy === 'intact'
  );
}

/**
 * Safety limit of each remembered id list. An id is meant to leave when its snapshot is gone, not
 * here: one that falls off early makes a damaged snapshot count as good again.
 */
export const DAMAGED_SNAPSHOT_LIMIT = 1_000;

/** The most days and weeks that doubtful snapshots may add to the policy. */
const EXTRA_KEEP_LIMIT = 50;

/** A recorded run that lost its shadow copy: the only kind that failed and still has a snapshot. */
export function lostShadowCopy(run: Pick<MachineBackupRun, 'ok' | 'snapshotId'>): boolean {
  return !run.ok && run.snapshotId !== undefined;
}

/** Whether `id` is on the list. restic uses 8-digit and 64-digit forms of one id, so either may be short. */
export function isDamagedSnapshot(id: string, damaged: readonly string[] | undefined): boolean {
  return (damaged ?? []).some(
    (d) => d === id || (Math.min(d.length, id.length) >= 8 && (d.startsWith(id) || id.startsWith(d))),
  );
}

/**
 * The policy to hand to `restic forget` while damaged snapshots are listed: restic counts them like
 * any other, so each gets a day and a week of its own and pushes no good one out by number.
 */
export function retentionWithDamaged(retention: BackupRetention, damagedListed: number): BackupRetention {
  const extra = Math.min(EXTRA_KEEP_LIMIT, damagedListed);
  return {
    keepDaily: Math.min(3650, retention.keepDaily + extra),
    keepWeekly: Math.min(3650, retention.keepWeekly + extra),
  };
}

/** How many of the damaged and unverified snapshots still exist; without a listing, all remembered. */
export function countDoubtful(
  machine: Pick<MachineBackup, 'damagedSnapshots' | 'unverifiedSnapshots'>,
  listedIds: readonly string[] | undefined,
): number {
  const ids = [...(machine.damagedSnapshots ?? []), ...(machine.unverifiedSnapshots ?? [])];
  return listedIds?.filter((id) => isDamagedSnapshot(id, ids)).length ?? ids.length;
}

/**
 * The note for a retention pass that only the shadow copy held back. `ok`, because nothing failed:
 * the card warns about a pass that is not.
 */
export function retentionSkippedByShadowCopy(
  input: Parameters<typeof mayApplyRetention>[0],
  at: string,
): MachineRetentionOutcome | undefined {
  if (mayApplyRetention(input) || !mayApplyRetention({ ...input, shadowCopy: 'intact' })) return undefined;
  return {
    at,
    ok: true,
    message: 'Old restore points were kept: the shadow copy of the last run could not be confirmed as intact.',
  };
}
