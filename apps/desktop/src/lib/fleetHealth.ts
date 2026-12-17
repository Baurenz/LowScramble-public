import type { DaemonStatus, MachineBackupStatus } from '@lowscramble/ipc';
import { summariseDaemon } from '@/lib/daemonState';
import { formatRelative } from '@/lib/format';
import { newestRestorePointAt } from '@/lib/ipcGuards';
import { aggregate, type Tone } from '@/store/useAppStore';

/**
 * Every "is this machine OK" verdict in the app, in one place.
 *
 * Two levels, and they are kept apart on purpose:
 *
 * - {@link healthOf} — ONE machine backup (a restic repository). The alarm is on the AGE OF THE
 *   NEWEST RESTORE POINT, never on whether the last job reported an error: a scheduler that never
 *   fires emits no failure, which is exactly the "silently stopped backing up" case the machine-
 *   backup docs call the worst kind.
 * - {@link deviceVerdict} — ONE device (a daemon), folding together its machine backups, its own
 *   health (signed out, Scramble down) and its folder syncs into the single line the Home screen
 *   shows. Restore points outrank folder syncs: a failed SSH sync is "look at this", a machine with
 *   no usable restore point is "this cannot be recovered".
 *
 * Moved out of `BackupsScreen` when that screen and the old Overview were merged into Home, so the
 * device switcher and Home can never disagree about the same machine.
 */

/** Past this, a restore point is old enough that something is probably wrong. */
const STALE_AFTER_HOURS = 48;
/** Past this, treat it as broken rather than late. */
const BROKEN_AFTER_HOURS = 24 * 7;

/** Worst first. `offline` (can't tell / not set up) sits between a problem and a healthy device. */
const TONE_RANK: Record<Tone, number> = { error: 0, warn: 1, offline: 2, sync: 3, ok: 4 };

export function toneRank(tone: Tone): number {
  return TONE_RANK[tone];
}

/**
 * "5 d ago" for anything inside a week, "on Nov 2" beyond it.
 *
 * `formatRelative` falls back to a full timestamp past seven days, which reads wrong inside a
 * sentence ("the newest restore point is Nov 02, 2026, 04:20:00 old").
 */
function agePhrase(iso: string | undefined): string {
  if (iso === undefined) return 'unknown';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 'unknown';
  if ((Date.now() - ms) / 86_400_000 < 7) return formatRelative(iso);
  return `on ${new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

export interface MachineHealth {
  tone: Tone;
  headline: string;
  detail: string;
}

/**
 * How a machine reads right now, as one tone and one sentence.
 *
 * Ordered deliberately: "nothing can be restored" outranks everything, because a machine with a
 * running job and no snapshot is still a machine that cannot be recovered.
 *
 * A run in flight is said out loud rather than hidden: "newest restore point 5 d ago" beside a
 * backup that started this morning is not a dead daemon, and reading it as one sends the user off
 * to debug a machine that is working.
 */
export function healthOf(machine: MachineBackupStatus, now: number): MachineHealth {
  const running = machine.progress !== undefined;

  if (machine.protection === 'none') {
    return {
      tone: 'error',
      headline: 'No restore point',
      detail: running
        ? 'Still taking the first one — nothing can be recovered until it completes.'
        : 'This machine cannot be recovered. Nothing has ever finished.',
    };
  }

  // `undefined` means "the status cannot say" — NOT "old". `firstSnapshotAt` used to stand in here,
  // and it is the day the machine FIRST became recoverable: a machine nobody had opened since the
  // daemon started (the daemon only lists a repository on request) read "Backup has stopped" fifteen
  // days after its seed, beside a run that had finished that morning. Staleness is only ever judged
  // from a date that really is the newest restore point's.
  const at = newestRestorePointAt(machine);
  const ageHours = at !== undefined ? (now - Date.parse(at)) / 3_600_000 : undefined;
  const runningNote = running ? ' A backup is running now and adds a new one when it finishes.' : '';

  if (ageHours !== undefined && ageHours > BROKEN_AFTER_HOURS) {
    return running
      ? {
          tone: 'error',
          headline: 'Long overdue',
          detail: `Newest restore point ${agePhrase(at)}.${runningNote}`,
        }
      : {
          tone: 'error',
          headline: 'Backup has stopped',
          detail: `Newest restore point ${agePhrase(at)}. Nothing has run since.`,
        };
  }
  if (ageHours !== undefined && ageHours > STALE_AFTER_HOURS) {
    return {
      tone: 'warn',
      headline: 'Falling behind',
      detail: `Newest restore point ${agePhrase(at)}.${runningNote}`,
    };
  }
  // A FAILED last run is not a "hold" in the everything-is-fine sense the other arms are, even
  // though the daemon models it as one. Folding it into the yellow "Waiting" bucket alongside
  // "paused on purpose" and "waiting for quota" would understate a real failure on the one screen
  // built to surface exactly that — and it would do so most often in the case that matters least
  // obviously: a machine whose last run failed but whose previous snapshot is still fresh.
  if (machine.hold?.kind === 'error') {
    return { tone: 'error', headline: 'Last run failed', detail: machine.hold.message };
  }
  if (machine.hold !== undefined) {
    return { tone: 'warn', headline: 'Waiting', detail: describeHold(machine.hold) };
  }
  // An unplugged disk: everything else IS backed up and restorable, so this is a warning naming what
  // is missing from the restore point — never the red "nothing works" of a failed run.
  const skipped = machine.lastRun?.skippedMounts;
  if (skipped !== undefined && skipped.length > 0) {
    return {
      tone: 'warn',
      headline: 'Partly backed up',
      detail:
        `${skipped.join(', ')} ${skipped.length === 1 ? 'was' : 'were'} not mounted, so ` +
        `${skipped.length === 1 ? 'it is' : 'they are'} NOT in the newest restore point and cannot be restored from it. ` +
        'Everything else is backed up. Plug it in or mount it and the next run picks it up.',
    };
  }
  return {
    tone: 'ok',
    headline: 'Protected',
    detail:
      (at !== undefined
        ? `Newest restore point ${agePhrase(at)}.`
        : `Recoverable since ${agePhrase(machine.firstSnapshotAt)}.`) +
      (running ? ' A backup is running now.' : ''),
  };
}

/**
 * A hold in one sentence.
 *
 * Every arm reads as "nothing is wrong, here is why nothing is happening" except `error`, because
 * that is what a hold IS — the pause switch is meant to be left off for days, and a quota wait
 * resolves itself. Only the last one asks the user to do anything.
 */
function describeHold(hold: NonNullable<MachineBackupStatus['hold']>): string {
  switch (hold.kind) {
    case 'paused':
      return 'Paused on purpose — nothing will run until it is switched back on.';
    case 'waiting-for-quota':
      return hold.cause === 'budget-spent'
        ? "This machine's share of today's upload allowance is spent. It continues when the window resets."
        : "The account's daily upload allowance is nearly gone. It continues when the window resets.";
    case 'metered':
      return hold.needsDecision
        ? 'Waiting on an unlimited connection for two days — it needs your decision.'
        : 'Waiting for an unlimited connection. It continues by itself once there is one.';
    case 'quota-unreadable':
    case 'error':
      return hold.message;
  }
}

// ── folder syncs ────────────────────────────────────────────────────────────────────────────────

export interface FolderSyncCounts {
  /** Enabled folder pairs, Scramble Cloud and SSH targets together. */
  pairs: number;
  /** Pairs whose last run failed. A deliberate stop and a declined run are not failures. */
  failed: number;
  conflicts: number;
  /** Folders held on an upload-allowance decision nobody has answered. */
  pendingDecisions: number;
}

/**
 * Counted from `lastSync`, not only from live progress.
 *
 * `aggregate().errored` reads the live-progress map, which is empty for a run that failed before
 * this window opened — the NAS pair sat red for four days after its last attempt and a freshly
 * opened Home would have called the device clean.
 */
export function folderSyncCounts(status: DaemonStatus): FolderSyncCounts {
  let pairs = 0;
  let failed = 0;
  for (const vault of status.vaults) {
    for (const pair of vault.folders) {
      if (!pair.enabled) continue;
      pairs += 1;
      // A declined run IS a failed `lastSync`, and calling it a failure would blame the safety net.
      if (pair.hold !== undefined) continue;
      // A run the user stopped is `ok: false` too, and is no more a fault here than on an SSH target.
      if (pair.progress?.phase === 'error' || (pair.lastSync?.ok === false && pair.lastSync.cancelled !== true)) {
        failed += 1;
      }
    }
  }
  for (const target of status.directTargets ?? []) {
    for (const pair of target.folders) {
      if (!pair.enabled) continue;
      pairs += 1;
      if (pair.progress?.phase === 'error' || (pair.lastSync?.ok === false && pair.lastSync.cancelled !== true)) {
        failed += 1;
      }
    }
  }
  const totals = aggregate(status, {});
  return { pairs, failed, conflicts: totals.conflicts, pendingDecisions: totals.pendingDecisions };
}

// ── one device ──────────────────────────────────────────────────────────────────────────────────

/** What a disposable `status` fetch against one device came back with. */
export type DeviceProbe =
  | { kind: 'loading' }
  | { kind: 'needs-token' }
  | { kind: 'unreachable'; message: string }
  | { kind: 'ok'; status: DaemonStatus };

export interface DeviceVerdict {
  tone: Tone;
  headline: string;
  detail: string;
  /** Where the verdict came from — lets the banner tell "problem" from "could not check". */
  source: 'checking' | 'unreachable' | 'machine' | 'device' | 'folders' | 'none';
}

interface Candidate extends DeviceVerdict {
  /** Lower wins a tie: restore points first, then the device itself, then folder syncs. */
  priority: number;
}

function plural(n: number, one: string, many: string): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

/** The machine backup that decides a device's verdict: the weakest, and of equals the oldest. */
export function weakestMachine(
  machines: readonly MachineBackupStatus[],
  now: number,
): { machine: MachineBackupStatus; health: MachineHealth } | undefined {
  let worst: { machine: MachineBackupStatus; health: MachineHealth } | undefined;
  for (const machine of machines) {
    const health = healthOf(machine, now);
    if (worst === undefined) {
      worst = { machine, health };
      continue;
    }
    const diff = toneRank(health.tone) - toneRank(worst.health.tone);
    if (diff < 0) {
      worst = { machine, health };
    } else if (diff === 0) {
      // Between equals, the one whose newest restore point is OLDEST — "7 h ago" beside a machine
      // whose newest is 11 h old would promise more than the daemon can back up. Unknown ranks as
      // the weakest of its tone.
      const a = newestRestorePointAt(machine);
      const b = newestRestorePointAt(worst.machine);
      const older = a === undefined ? b !== undefined : b !== undefined && Date.parse(a) < Date.parse(b);
      if (older) worst = { machine, health };
    }
  }
  return worst;
}

/**
 * One device, one verdict.
 *
 * A device is "fine" only when EVERYTHING it is responsible for is fine; otherwise the worst thing
 * wins and says so in words. When the winner is not a restore-point problem the verdict still states
 * that the backups themselves are fine — the first question about a red card is "can I still
 * recover this machine?", and the answer should not need a click.
 */
export function deviceVerdict(probe: DeviceProbe, now: number): DeviceVerdict {
  switch (probe.kind) {
    case 'loading':
      return { tone: 'sync', headline: 'Checking…', detail: 'Asking this device for its state.', source: 'checking' };
    case 'needs-token':
      return {
        tone: 'offline',
        headline: 'Needs a token',
        detail: 'This device is on the tailnet but no access token is saved for it yet — add one in Settings.',
        source: 'unreachable',
      };
    case 'unreachable':
      return {
        tone: 'offline',
        headline: "Can't be reached",
        detail: `${probe.message} A device that cannot be reached is not necessarily one that is not backing up — but nothing here can confirm it.`,
        source: 'unreachable',
      };
    case 'ok':
      break;
  }

  const { status } = probe;
  const machines = status.machineBackups ?? [];
  const weakest = weakestMachine(machines, now);
  const candidates: Candidate[] = [];

  if (weakest !== undefined) {
    candidates.push({
      tone: weakest.health.tone,
      headline: machines.length > 1 ? `${weakest.machine.displayName}: ${weakest.health.headline}` : weakest.health.headline,
      detail: weakest.health.detail,
      source: 'machine',
      priority: 0,
    });
  }

  // The device's own health. `summariseDaemon` already words these well (signed out, Scramble is
  // down, degraded); only the three non-ready states are read from it, because "ready" says nothing
  // the folder and machine lines do not say better.
  if (status.health !== 'ready') {
    const daemon = summariseDaemon(
      { state: 'connected', info: { mode: 'local', hasToken: true, keychainAvailable: true } },
      status,
      aggregate(status, {}),
    );
    candidates.push({ tone: daemon.tone, headline: daemon.label, detail: daemon.detail, source: 'device', priority: 1 });
  }

  const folders = folderSyncCounts(status);
  if (folders.failed > 0) {
    candidates.push({
      tone: 'warn',
      headline: `${plural(folders.failed, 'folder sync', 'folder syncs')} failed`,
      detail: 'Nothing was deleted. Open the device to see which one and why.',
      source: 'folders',
      priority: 2,
    });
  }
  if (folders.conflicts > 0) {
    candidates.push({
      tone: 'warn',
      headline: 'Needs a decision',
      detail: `${plural(folders.conflicts, 'file changed', 'files changed')} on both sides. Both versions are kept until you choose.`,
      source: 'folders',
      priority: 2,
    });
  }
  if (folders.pendingDecisions > 0) {
    candidates.push({
      tone: 'warn',
      headline: 'Waiting on you',
      detail: `${plural(folders.pendingDecisions, 'folder is', 'folders are')} held until you decide how to fit it into the daily upload allowance.`,
      source: 'folders',
      priority: 2,
    });
  }

  candidates.sort((a, b) => toneRank(a.tone) - toneRank(b.tone) || a.priority - b.priority);
  const top = candidates[0];

  if (top === undefined) {
    // Nothing configured at all. Neutral, not green: a laptop with no machine backup is a gap, but
    // a compute-only box is intentional, and this screen cannot tell which.
    return {
      tone: 'offline',
      headline: 'No machine backup',
      detail: folders.pairs > 0 ? 'Only folder syncs run here.' : 'Nothing is set up on this device yet.',
      source: 'none',
    };
  }

  const backupsFine = weakest !== undefined && weakest.health.tone === 'ok';
  return {
    tone: top.tone,
    headline: top.headline,
    detail: top.source !== 'machine' && backupsFine ? `${top.detail} Backups are fine.` : top.detail,
    source: top.source,
  };
}

// ── the whole fleet ─────────────────────────────────────────────────────────────────────────────

export interface FleetSummary {
  tone: Tone;
  headline: string;
  detail: string;
  total: number;
  /** Devices with a real problem (warn or error). */
  attention: number;
  /** Devices that could not be checked at all. */
  unreachable: number;
  checking: number;
  /** Devices that answered but have no machine backup set up at all. */
  uncovered: number;
}

/**
 * The banner above the cards.
 *
 * Green means EVERY device is green — "everything is backed up" must never be said beside a device
 * that has no machine backup, is still starting, or could not be asked. Each of those gets its own
 * words instead.
 */
export function fleetSummary(verdicts: readonly DeviceVerdict[]): FleetSummary {
  const total = verdicts.length;
  const checking = verdicts.filter((v) => v.source === 'checking').length;
  const unreachable = verdicts.filter((v) => v.source === 'unreachable').length;
  const uncovered = verdicts.filter((v) => v.source === 'none').length;
  const attention = verdicts.filter((v) => v.tone === 'error' || v.tone === 'warn').length;
  const base = { total, attention, unreachable, checking, uncovered };

  if (total === 0) {
    return { ...base, tone: 'offline', headline: 'No devices found', detail: 'Nothing on the tailnet runs a LowScramble daemon right now.' };
  }
  if (attention > 0) {
    const anyError = verdicts.some((v) => v.tone === 'error');
    return {
      ...base,
      tone: anyError ? 'error' : 'warn',
      headline: `${String(attention)} of ${String(total)} ${total === 1 ? 'device needs' : 'devices need'} a look`,
      detail: anyError
        ? 'At least one device cannot be recovered or has stopped backing up. Open the red one first.'
        : 'Nothing is lost, but something is late or waiting. Open the amber ones to see why.',
    };
  }
  if (checking > 0) {
    return { ...base, tone: 'sync', headline: 'Checking your devices…', detail: `${String(total - checking)} of ${String(total)} answered so far.` };
  }
  if (unreachable > 0) {
    return {
      ...base,
      tone: 'warn',
      headline: `${plural(unreachable, 'device', 'devices')} could not be checked`,
      detail: 'Everything that answered is fine. The rest is unknown — not necessarily broken.',
    };
  }
  if (uncovered > 0) {
    return {
      ...base,
      tone: 'offline',
      headline: 'Every backup that exists is fine',
      detail: `${plural(uncovered, 'device has', 'devices have')} no machine backup set up. That is a gap on a laptop and intentional on a compute-only box — this screen cannot tell which.`,
    };
  }
  if (verdicts.some((v) => v.tone !== 'ok')) {
    // A device that is still starting (tone `sync`) or anything else not yet green: not a problem,
    // but not yet a reason to say everything is backed up.
    return { ...base, tone: 'sync', headline: 'Starting up…', detail: 'At least one device is still coming up. This updates by itself.' };
  }
  return { ...base, tone: 'ok', headline: 'Everything is backed up', detail: 'Every device has a recent restore point and nothing is waiting on you.' };
}
