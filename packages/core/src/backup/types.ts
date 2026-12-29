/**
 * Machine backups: a whole machine (or one OS of a dual-boot) captured into a restic repository on
 * Scramble Cloud, with dated restore points.
 *
 * A deliberately separate model from both {@link import('../vaults/types.js').Vault} and
 * {@link import('../direct/types.js').DirectTarget}. A vault is the crypto/keying unit for a
 * *folder that lives in two places*; a machine backup is a one-way archive of a *whole filesystem*
 * whose engine (restic) owns its own encryption, its own dedup index and its own retention. It has
 * no bisync baseline, no conflicts, no crypt remote of ours, and no notion of "the other side"
 * — see the vault doc `features/Machine-Restore-Points.md`.
 *
 * ## The three facts this model exists to keep honest
 *
 * 1. **No snapshot exists until a run COMPLETES.** An interrupted `restic backup` commits nothing,
 *    however many bytes it uploaded. So {@link MachineBackup.firstSnapshotAt} — not a byte
 *    percentage — is the only field that may ever be rendered as "this machine can be recovered".
 * 2. **Interrupting is free, and it is the pause mechanism.** restic keeps every pack it already
 *    uploaded and indexes it, so the next run re-walks the tree and sends only what is new. That is
 *    why {@link MachineBackup.enabled} is a real pause switch (travel on a mobile plan) and why a
 *    {@link MachineBackupRun} stopped on purpose is not a failure.
 * 3. **Every daemon backs up ITSELF.** The GUI configures other machines over the tailnet control
 *    API, but their data never routes through the machine showing the GUI. The one exception is
 *    modelled explicitly rather than hidden — see {@link MachineBackupExecutor}.
 *
 * Device-local only, exactly like `FolderPair.localPath` and `DirectTarget.host`: a machine backup
 * names absolute paths on one machine and says which daemon runs it, so none of it may ever reach
 * `GlobalSettings`/the synced settings channel.
 */

import { isAbsolute, resolve } from 'node:path';
import type { RestoreProof } from './proof.js';

/** Which operating system's filesystem is being captured. Decides VSS and the default excludes. */
export type MachineOs = 'windows' | 'linux' | 'macos' | 'other';

/**
 * Who runs restic for this machine, and whose name its snapshots carry.
 *
 * `self` is the rule: the daemon on the machine backs the machine up. `mounted` is the one accepted
 * exception, and it exists for the NAS — a DS220j with 473 MiB of RAM cannot run a dedup engine, so
 * homeserver runs `restic backup /mnt/nas/share` into the NAS's *own* repository. The snapshots
 * belong to the NAS; homeserver is only the executor ("it's just ownership", Laurenz 2026-08-16).
 *
 * The distinction is load-bearing rather than cosmetic: restic stamps every snapshot with the host
 * it ran on and groups parent-snapshot lookups by `host,paths`. Left to default, the NAS's restore
 * points would be filed under `homeserver`, and moving the executor to another box later would orphan
 * the whole chain. So `mounted` carries the owner's name explicitly and it is passed as
 * `restic --host`.
 */
export type MachineBackupExecutor =
  | { kind: 'self' }
  | {
      kind: 'mounted';
      /** Hostname stamped into each snapshot: the OWNER machine, never the executor. */
      snapshotHost: string;
      /**
       * Absolute path on the executor where the owner's filesystem is mounted.
       *
       * A run must prove this is a real mount before starting. An unmounted mount point is an empty
       * directory, and backing one up would commit a snapshot saying the machine holds no files —
       * which retention would then happily keep while ageing out the last good one.
       */
      mountPath: string;
    };

/**
 * How many restore points to keep. Laurenz, 2026-08-16, in his own words: *"two weeks ago, one week
 * ago… today, yesterday, and two days ago."* → `--keep-daily 3 --keep-weekly 2`.
 *
 * The two-week end is **rolling**, not a fixed base: restic's `forget` re-evaluates the policy every
 * time, so "two weeks ago" always means two weeks before now. Exactly two knobs, deliberately: every
 * extra retention dimension restic offers (hourly/monthly/yearly/last-n) is another way for the
 * policy to disagree with the list of dates the GUI promises.
 */
export interface BackupRetention {
  /** Newest N calendar days, one snapshot each. */
  keepDaily: number;
  /** Newest N calendar weeks, one snapshot each. */
  keepWeekly: number;
}

export const DEFAULT_RETENTION: BackupRetention = { keepDaily: 3, keepWeekly: 2 };

/**
 * Folder inside the Scramble remote that holds every machine's repository.
 *
 * A repo path is forced under this prefix (see `MachineBackupManager`) because restic writes
 * content-addressed pack files, not files: pointed at a vault's subtree it would scatter opaque
 * blobs through folders the user browses in the Scramble web app.
 */
export const MACHINE_BACKUP_REPO_ROOT = 'machine-backups';

/**
 * Tag on the first, still-seeding runs. Purely informational — it does not change retention, and
 * `forget` is never scoped by it (a policy that ignored the seed snapshot would keep it forever).
 */
export const SEED_TAG = 'seed';

/**
 * Tag stamped on any Windows snapshot taken **without** a VSS filesystem snapshot.
 *
 * `--use-fs-snapshot` needs elevation. Without it restic simply skips every file Windows holds open
 * — registry hives, `NTUSER.DAT`, anything in use — and still commits a perfectly ordinary-looking
 * snapshot. That snapshot is a real, useful backup of everything readable, and it is **not a
 * restorable Windows**. The tag is what keeps those two things from being confused a year later,
 * and it is derived from the run rather than accepted from a caller (`ResticRunner` refuses to
 * take it as an input) so nothing can label a VSS-less run as complete.
 */
export const NO_VSS_TAG = 'no-vss';

/**
 * Prefix for the tag that scopes a snapshot to the one {@link MachineBackup} that produced it.
 *
 * A repository can hold snapshots that do NOT belong to this machine's configured backup at all —
 * a one-off manual `restic backup` run into the same repo, or (before this tag existed) any earlier
 * run — and `restic --host` alone does not separate them: `host` is the OWNER machine name
 * ({@link MachineBackupExecutor}), which both the real machine backup and a stray manual run share.
 * Reproduced live 2026-08-16: a 664 MB `restic backup C:\ffmpeg` test run, tagged only
 * `roundtrip-test`, landed in `machine-backups/workstation-windows` beside the real backup and was
 * counted as this machine's own restore point — `protection: 'protected'` for a machine that had
 * never actually completed a run. See {@link machineTagFor}.
 *
 * A colon is a valid restic tag character (`normaliseTags` in `ResticRunner.ts` only rejects a
 * comma, a NUL byte, over 64 characters, and the reserved {@link NO_VSS_TAG}) — chosen over a plain
 * dash so the prefix reads unambiguously as a namespace, not part of the id.
 */
export const MACHINE_TAG_PREFIX = 'machine:';

/**
 * The tag every run of one machine backup must carry, so `restic snapshots --tag` can answer "is
 * this MINE" completely — see {@link MACHINE_TAG_PREFIX}. Stamped on EVERY run from the day a
 * machine is created, not just while seeding (unlike {@link SEED_TAG}, which is informational only):
 * a run missing this tag is exactly the ambiguity the tag exists to remove, so there is no run for
 * which it may be optional.
 *
 * A repository's pre-existing (untagged, or differently-tagged) snapshots simply stop being counted
 * once a client starts filtering by this tag — no migration and no manual cleanup of an old
 * repository is required for correctness.
 */
export function machineTagFor(machineId: string): string {
  return `${MACHINE_TAG_PREFIX}${machineId}`;
}

/**
 * Default daily upload budget: 68 GB (Laurenz, 2026-08-16, final — iterated 20 → 30 → 40 → 50 → 68).
 *
 * This deliberately overshoots the app's own 80 % planning ceiling (56 GB of the 70 GB account cap)
 * to roughly 97 %. Accepted with eyes open: the downside of overshooting is the quota 403, which the
 * scheduler already treats as a clock (pause until reset) rather than a fault, so the worst case is
 * a day's delay, not damage.
 */
export const DEFAULT_DAILY_BUDGET_BYTES = 68 * 1024 ** 3;

/**
 * Stop when the ACCOUNT reports this little of the daily allowance left: 2 GB.
 *
 * *"Combined, we stop this if we have only two gigabytes left to upload, also considering other
 * projects."* — the figure is account-wide and tool-agnostic, which is the whole point: restic
 * uploads through its own rclone child and never touches `UploadLedger`, so only the server's own
 * number can arbitrate between a machine backup and the vault syncs running beside it.
 */
export const DEFAULT_RESERVE_BYTES = 2 * 1024 ** 3;

/**
 * Smallest reserve a machine may be configured with — the same 2 GB the default sets.
 *
 * The reserve is a floor, so it may be raised and never lowered: it is the only thing standing
 * between a whole-machine seed and `DailyUploadQuotaExceeded`, a **non-retryable** 403 that takes
 * every vault sync on the account down with it for the rest of the window. `reserveBytes: 0` used
 * to be accepted end to end, which deleted the guard entirely while looking like a setting.
 *
 * It is also the smallest reserve that can be *enforced* at all. The brake does not watch a byte
 * counter; it **samples** the account's own figure once a minute (the daemon's `QUOTA_POLL_MS`), and
 * at the bridge's measured peak of ~8.6 MiB/s one sample interval is ~0.5 GB. 2 GB is four samples
 * — a reserve below that would be overshot by the sampling before it could ever fire.
 */
export const MIN_RESERVE_BYTES = DEFAULT_RESERVE_BYTES;

/**
 * Longest burst window a machine may be configured with: 720 minutes (12 h).
 *
 * The burst is only sound because it runs "shortly before the reset": the room the normal reserve
 * keeps for manual uploads during the day stops being needed as the window closes, and 12 h is half
 * of it — past that the premise no longer holds and the window is a second daily budget in disguise.
 */
export const MAX_BURST_WINDOW_MINUTES = 720;

/**
 * Smallest daily budget a machine may be given: 1 GB.
 *
 * Same sampling argument as {@link MIN_RESERVE_BYTES} — a budget smaller than two poll intervals
 * cannot be honoured by a brake that only looks once a minute. And zero is refused for a second,
 * worse reason: a machine with no budget never starts a run and shows nothing but "waiting for
 * quota" forever, which is precisely the failure this feature exists to prevent — a machine that
 * has silently stopped backing itself up is invisible until the day it is needed.
 */
export const MIN_DAILY_BUDGET_BYTES = 1024 ** 3;

/**
 * How many unreadable-file paths one run keeps as a sample (see `MachineBackupProgress.unreadable`).
 *
 * A sample for a tooltip, never an audit trail — `errors` remains the true count, and the two can
 * legitimately disagree. Bounded because the array is copied into every progress frame (~1/s) and
 * persisted into `device.json`: a run over a locked profile directory can produce tens of thousands
 * of these. Lives here rather than in `ResticRunner` so the settings loader can re-bound what it
 * reads back without depending on the runner.
 */
export const UNREADABLE_SAMPLE_LIMIT = 50;

/**
 * Names excluded at the root of every Windows source.
 *
 * Not an optimisation and not the "regenerable trees" trade-off (`WinSxS`, package caches — that
 * one is Laurenz's call and is NOT applied anywhere). These are locked by Windows so they cannot be
 * read at all, meaningless to restore because Windows recreates them, and `hiberfil.sys` is a raw
 * RAM dump rewritten on every lid-close — it would poison every nightly delta forever, not just the
 * seed. Measured 2026-08-16: 19 + 13 GB + 16 MB = 32 GB.
 */
export const WINDOWS_ROOT_EXCLUDES: readonly string[] = [
  'pagefile.sys',
  'hiberfil.sys',
  'swapfile.sys',
  '$Recycle.Bin',
  'System Volume Information',
];

/**
 * Legacy Windows junctions that are pure duplicates of content already captured via its real path
 * — same technical-necessity category as {@link WINDOWS_ROOT_EXCLUDES}, **not** the "regenerable
 * trees" judgment call that module's own docs explicitly declines to make (WinSxS, package caches).
 * There is no size/importance decision here: everything under one of these paths is, byte for byte,
 * the same content restic already walks under its real name (`C:\Users\<name>\AppData\Roaming` for
 * `Application Data`, `...\Documents` for `My Documents`, and so on) — following the junction adds
 * zero additional protection and only inflates the scan estimate and wastes walk time re-reading
 * what is already stored. `Documents and Settings` alone re-walks the ENTIRE `Users` tree a second
 * time. Verified live 2026-08-26: every profile on a real machine (`Default`, plus every real user)
 * carried the full ~10-junction set below.
 *
 * `*` matches one path segment (restic's own glob semantics) so this covers every username without
 * needing to enumerate profiles at exclude-list-build time.
 */
export const WINDOWS_DUPLICATE_JUNCTION_NAMES: readonly string[] = [
  'Application Data',
  'Cookies',
  'Local Settings',
  'My Documents',
  'NetHood',
  'PrintHood',
  'Recent',
  'SendTo',
  'Start Menu',
  'Templates',
];

/**
 * Names excluded at the root of every Linux source.
 *
 * These four are kernel-exposed pseudo-filesystems, mounted at these exact paths by the
 * kernel/init on effectively every Linux system — never real files, always regenerated, and in
 * `/proc`'s case containing entries like `/proc/kcore` that present as a "file" reflecting live
 * physical memory. restic cannot tell that apart from real data by walking it; it must be excluded
 * outright, same reasoning as {@link WINDOWS_ROOT_EXCLUDES}. Found live 2026-08-24: a machine
 * backup with `sourcePaths: ['/']` and no configured excludes had no way to avoid these — nothing
 * in this codebase defaults `--one-file-system` on (see `ResticBackupArgsInput.oneFileSystem`,
 * deliberately off so a whole-machine backup still captures other real mounted storage), so the
 * walk was free to descend into them, and did.
 *
 * `/tmp` is deliberately NOT in this list. Unlike the four below it is not universally a separate
 * pseudo-filesystem — some systems keep it as real, persistent storage on the root filesystem —
 * so dropping it here would be a guess, not a verified fact the way these four are.
 */
/**
 * Per-profile Windows paths that hold nothing readable — excluded under every `Users/*` profile.
 *
 * `AppData\Local\Microsoft\WindowsApps` is the app-execution-alias directory: the stubs that make
 * `winget`, `notepad` or `pwsh` work as commands. Every entry is a **0-byte reparse point**
 * (`IO_REPARSE_TAG_APPEXECLINK`), not an executable — opening one fails with "The file cannot be
 * accessed by the system" for EVERY caller, at every privilege level, because there is no content
 * behind it to open. Windows recreates them when the Store app is installed.
 *
 * Same technical-necessity category as {@link WINDOWS_ROOT_EXCLUDES}, and NOT the "regenerable
 * trees" judgment call this module declines to make: nothing is being traded away, because there is
 * nothing there. Verified live 2026-09-21 on Workstation — an ELEVATED VSS run still reported exactly
 * these 170 paths as unreadable (`winget.exe`: `Length 0`, `Attributes Archive, ReparsePoint`), which
 * is what made an otherwise-complete snapshot keep announcing that files were missing.
 *
 * The real Store payloads live in `C:\Program Files\WindowsApps` — a different path, genuinely full
 * of content, and readable once the run is elevated. It is deliberately NOT excluded here.
 */
export const WINDOWS_PROFILE_UNREADABLE_PATHS: readonly string[] = [
  'AppData/Local/Microsoft/WindowsApps',
];

/**
 * The same app-execution-alias stubs, in the one profile that does NOT live under `Users\` — the
 * SYSTEM account's (`C:\Windows\System32\config\systemprofile`), so {@link WINDOWS_PROFILE_UNREADABLE_PATHS}
 * and its `Users/*` prefix never reached it.
 *
 * Verified live 2026-10-01 on Workstation: after the per-user exclude shipped, an elevated VSS run still
 * reported 6 unreadable paths, every one a `Length 0`, `Archive, ReparsePoint` `.exe` under this
 * directory (`ActionsMcpHost.exe`, `ShellMcpServers.Packaging.exe`, …) — the same
 * `IO_REPARSE_TAG_APPEXECLINK` placeholders, nothing behind them to read. Only the path that was
 * actually observed is listed; `Windows\ServiceProfiles\*` has the same layout in principle but was
 * not checked, and an exclude is a promise that nothing real is skipped.
 *
 * Relative to the system drive root, applied only there (see `mergeMachineExcludes`).
 */
export const WINDOWS_SYSTEM_PROFILE_UNREADABLE_PATHS: readonly string[] = [
  'Windows/System32/config/systemprofile/AppData/Local/Microsoft/WindowsApps',
];

export const LINUX_ROOT_EXCLUDES: readonly string[] = ['proc', 'sys', 'dev', 'run'];

/**
 * The Scramble WebDAV bridge's own scratch files, excluded at the root of every Linux source.
 *
 * `scramble-cli webdav` buffers each upload to `<tmpdir>/scramble-webdav-upload-<uuid>` and deletes
 * it when the upload ends — so on a machine that is uploading while it is being backed up (homeserver:
 * the bridge runs on the same box) the file is listed by restic's walk and gone by the time restic
 * opens it. restic reports that as an unreadable file (`exit 3`), and the restore point announced
 * "1 file could not be read" every night. Verified live 2026-10-02: the one unreadable path of the
 * night was `/var/tmp/scramble-webdav-upload-c7e1b985-…`, and `/var/tmp` also held ~3 GB of the
 * same buffers orphaned by earlier bridge crashes (since 2026-09-04).
 *
 * Nothing is traded away: the buffer is a COPY of bytes whose original lives where the client
 * pushed them from, it is rewritten from the start on the next attempt, and it was never a file
 * anyone kept. The name — a vendor prefix plus a uuid — matches nothing a user would own.
 *
 * Both tmpdirs because the shipped systemd unit sets `TMPDIR=/var/tmp` (to keep the bridge off a
 * RAM-backed `/tmp`) while any other launch falls back to the OS default `/tmp`.
 */
export const LINUX_BRIDGE_SCRATCH_EXCLUDES: readonly string[] = [
  'var/tmp/scramble-webdav-upload-*',
  'tmp/scramble-webdav-upload-*',
];

/** Why a run stopped early. **None of these is a failure** — see the module docs. */
export type MachineBackupStopReason =
  /** The user pressed Stop. */
  | 'user'
  /** The account's own daily-allowance figure hit the reserve, or this window's budget was spent. */
  | 'quota-brake'
  /** The machine's pause switch was turned off mid-run (travel, mobile data). */
  | 'paused'
  /** The daemon is shutting down. */
  | 'shutdown';

/** Where a run is in its lifecycle. */
export type MachineBackupPhase =
  | 'queued'
  /** restic is walking the tree to estimate totals (`--json` reports no bytes yet). */
  | 'scanning'
  | 'uploading'
  /** A snapshot was committed. The ONLY phase after which anything can be restored. */
  | 'done'
  /** Ended early on purpose. Packs are kept; the next run resumes from them. */
  | 'stopped'
  | 'error';

/** Terminal phases — a run in one of these will never emit progress again. */
export const TERMINAL_BACKUP_PHASES: ReadonlySet<MachineBackupPhase> = new Set<MachineBackupPhase>([
  'done',
  'stopped',
  'error',
]);

/** One machine backed up by this device. Device-local; never synced. */
export interface MachineBackup {
  /** Stable UUID. */
  id: string;
  /** User-facing name, e.g. "Workstation (Windows)". */
  displayName: string;
  os: MachineOs;
  /**
   * restic repository path inside the Scramble remote, e.g. `machine-backups/workstation-windows`.
   * Slash-separated, no leading slash, always under {@link MACHINE_BACKUP_REPO_ROOT}.
   */
  repoPath: string;
  /** Absolute paths handed to `restic backup`. A filesystem root is legal here — it is the point. */
  sourcePaths: string[];
  /**
   * Extra `--exclude` patterns on top of the mandatory ones. The defaults are folded in at argv
   * build time rather than stored, so a machine created before a default existed still gets it.
   */
  excludes: string[];
  /**
   * The pause switch. Off = no run is started; a run already in flight is stopped.
   *
   * It **resumes**, it does not restart: an interrupted restic commits no snapshot but keeps every
   * uploaded pack, so turning this back on after five days abroad continues where it left off with
   * no bookkeeping of ours.
   */
  enabled: boolean;
  /**
   * Bytes this machine may upload per quota **window** — not per run. See
   * {@link DEFAULT_DAILY_BUDGET_BYTES}, and never below {@link MIN_DAILY_BUDGET_BYTES}.
   *
   * Per window is load-bearing and was once only a comment: enforced per *run*, a night that was
   * braked at the budget and then resumed five minutes later (a daemon restart loses the pause, and
   * a manual "Back up now" never had one) started again with the whole budget free and spent it
   * twice. The daemon therefore carries what the machine has already been charged inside the current
   * window and hands it to the brake — see {@link MachineBackup.windowSpend}.
   */
  dailyBudgetBytes: number;
  /**
   * Stop when the account reports this little of the daily allowance left. See
   * {@link DEFAULT_RESERVE_BYTES}, and never below {@link MIN_RESERVE_BYTES}.
   */
  reserveBytes: number;
  /**
   * Whole minutes before the account's daily upload-quota reset during which this machine may spend
   * past its normal {@link reserveBytes} and {@link dailyBudgetBytes}, down to
   * {@link burstReserveBytes}. Absent or 0 = feature off. Never above
   * {@link MAX_BURST_WINDOW_MINUTES}.
   *
   * The normal reserve keeps room for manual uploads during the day; shortly before the reset that
   * room is no longer needed, so the rest may be used down to a small safety floor that keeps the
   * account clear of `DailyUploadQuotaExceeded` — a non-retryable 403 that takes every vault sync
   * on the account down with it for the rest of the window.
   */
  burstWindowMinutes?: number;
  /**
   * The floor that still holds inside the burst window (see {@link burstWindowMinutes}). Absent =
   * {@link MIN_RESERVE_BYTES}, never below it — it is the reserve that stands between the burst and
   * the non-retryable quota 403, so a smaller one would fail at exactly the moment the window
   * exists for.
   */
  burstReserveBytes?: number;
  retention: BackupRetention;
  executor: MachineBackupExecutor;
  /**
   * ISO 8601 — when the FIRST run committed a snapshot, i.e. when this machine first became
   * recoverable at all. Absent means nothing can be restored, however many bytes are up.
   *
   * Stored rather than derived so the red/green reading survives a restart and does not depend on
   * listing the repo over the single-core bridge on every status poll.
   */
  firstSnapshotAt?: string;
  /**
   * Bytes written into the repository across every run taken **before** the first snapshot landed.
   *
   * Persisted rather than summed in memory because the seed is a multi-day, multi-restart affair:
   * a daemon restart on day nine would otherwise reset the only figure that says how far along it
   * is. It stops growing the moment {@link firstSnapshotAt} is set — after that the question is
   * "when was the last restore point", not "how long until there is one".
   */
  seedUploadedBytes?: number;
  /**
   * What this machine has already been charged inside the current quota window.
   *
   * Persisted for the same reason {@link seedUploadedBytes} is, and it is the stronger case: kept
   * only in memory, a daemon restart handed the machine a *second* full {@link dailyBudgetBytes} in
   * the same window — and a restart is exactly what a braked seed lives through, because the run
   * that was braked is resumed by whichever daemon comes up next. The account's own figure still
   * bounds the damage (a forgotten counter can never breach {@link reserveBytes}, which is measured
   * against the server's remaining and no restart resets that), so what this protects is the
   * machine's own share — the reason a machine may be given a small budget at all.
   */
  windowSpend?: MachineWindowSpend;
  /** Outcome of the most recent attempt, success or not. */
  lastRun?: MachineBackupRun;
  /**
   * Ids of snapshots whose run lost its shadow copy, oldest first, capped at
   * `DAMAGED_SNAPSHOT_LIMIT`. They stay in the repository, but nothing may count them as good.
   */
  damagedSnapshots?: string[];
  /**
   * The same for runs whose shadow copy could not be checked. They count as good everywhere; only
   * retention leaves them extra room, in case they are not.
   */
  unverifiedSnapshots?: string[];
  /**
   * How the most recent retention pass (`restic forget`) went.
   *
   * Absent until one has run. See {@link MachineRetentionOutcome} for why this is persisted at all
   * rather than left in the log.
   */
  lastRetention?: MachineRetentionOutcome;
  /**
   * Restore-test results, oldest first, bounded per tier — see `proof.ts` for the ladder and rules.
   * Persisted (not derived) because the only way to know a restore point was TESTED is that a test
   * was recorded; nothing else on disk can reconstruct it.
   */
  proofs?: RestoreProof[];
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
}

/**
 * How the last `restic forget` ended.
 *
 * Retention failures are silent by construction: `forget` runs *after* the backup has already
 * committed its snapshot, so a card can read "Protected" while the policy that decides which days
 * are reachable has not run in a fortnight. That is not hypothetical — verified live 2026-09-07, a
 * stale exclusive lock (`PID 37429`, dead since 35 minutes after that machine's last boot) had
 * failed every single retention pass since 2026-08-24, and the only trace was a `warn` line.
 *
 * Deliberately not modelled as a hold: restore points are still being created and the machine is
 * still protected, so this must not stop anything or demand action. It is a fact the GUI can show.
 */
export interface MachineRetentionOutcome {
  at: string; // ISO 8601
  ok: boolean;
  /** One line, already written for display. */
  message: string;
}

/**
 * A machine's spending inside ONE quota window, as persisted.
 *
 * The reset time travels with the byte count and is not optional: a bare counter cannot say which
 * window it belongs to, so after a restart it would either be discarded (a second budget) or carried
 * into the wrong window (a machine that never runs again). Matching a stored window against an
 * observed one is `machineBackups.ts`'s `windowSpentBytes`.
 */
export interface MachineWindowSpend {
  /** Epoch ms at which the allowance this counter belongs to resets. */
  resetAt: number;
  /** Bytes charged to the machine inside that window. */
  bytes: number;
}

/**
 * The outcome of one `restic backup` invocation, as persisted.
 *
 * `ok` and {@link stopped} are independent on purpose: a run stopped by the quota brake has
 * `ok: false` (nothing was committed) but is exactly what was asked for, and a client must not
 * paint it red — same distinction `DirectSyncResult.cancelled` makes for a direct sync.
 */
export interface MachineBackupRun {
  id: string;
  machineId: string;
  startedAt: string; // ISO 8601
  finishedAt?: string; // ISO 8601
  phase: MachineBackupPhase;
  ok: boolean;
  /** Set when the run ended early on purpose. Not a failure. */
  stopped?: MachineBackupStopReason;
  /** restic snapshot id. Present **only** when a snapshot was actually committed. */
  snapshotId?: string;
  /**
   * `summary.data_added_packed` — the closest thing restic reports to "bytes uploaded".
   *
   * Only ever available from the FINAL summary, which is why it cannot drive a mid-run stop and why
   * the quota brake reads the account's own figure instead.
   */
  uploadedBytes?: number;
  /**
   * SOURCE bytes walked, not bytes sent.
   *
   * `summary.total_bytes_processed` when the run reached its summary; the last live progress frame's
   * `bytes_done` when it did not. The fallback is what makes this figure exist at all for a stopped
   * run — restic prints no summary when it is interrupted, and every night of a quota-braked seed is
   * an interrupted run. It matters because everything walked before a stop **is** in the repository,
   * so this is the only durable record of how much of the machine is already stored.
   *
   * Consequence for readers: on a run with `stopped` set this is the prefix that was reached, NOT
   * the size of the machine. Only a run that finished the walk has seen the total.
   */
  processedBytes?: number;
  processedFiles?: number;
  /**
   * A snapshot was committed but some source files could not be read (restic exit 3). The normal
   * outcome of a non-elevated Windows run; see {@link NO_VSS_TAG}.
   */
  incomplete?: boolean;
  errors: number;
  /** One line, already written for display. */
  message: string;
  /** Sample of paths that could not be read this run, most recent last. `errors` is the true count. */
  unreadable?: string[];
  /**
   * Declared mount points (a USB disk, a NAS) that were NOT mounted when this run started and so
   * were left out of the snapshot. The restore point is real for everything else but does NOT
   * contain these: a warning, never a failure. Retention is skipped after such a run so the older
   * snapshots that still hold the disk's files are not pruned meanwhile.
   */
  skippedMounts?: string[];
}

/** A live progress frame. Transient — never persisted; see `MachineBackupRun` for what survives. */
export interface MachineBackupProgress {
  machineId: string;
  runId: string;
  phase: MachineBackupPhase;
  /** Source files restic has finished with. */
  filesDone: number;
  totalFiles?: number;
  /** Source bytes restic has walked. **Not** bytes uploaded — dedup and compression sit between. */
  bytesDone: number;
  totalBytes?: number;
  /** 0–1, restic's own figure. */
  percentDone?: number;
  currentFile?: string;
  errors: number;
  etaSeconds?: number;
  /**
   * Paths restic could not read, most recent last. Bounded ({@link import('./ResticRunner.js').UNREADABLE_SAMPLE_LIMIT})
   * — a sample to show, not an audit trail; `errors` is still the true count. Windows' ordinary
   * non-elevated outcome (open-by-another-process, permission-denied system files) reads exactly
   * like any other unreadable-file error here — there is no separate "expected" bucket.
   */
  unreadable?: string[];
}

/**
 * One dated restore point, as listed by `restic snapshots --json`.
 *
 * Read-only by construction: this is the repository's own state, never something we author.
 */
export interface RestorePoint {
  /** Full restic snapshot id. */
  id: string;
  /** First 8 hex chars — what restic's own CLI shows and what a user would type. */
  shortId: string;
  at: string; // ISO 8601
  /** The host stamped into the snapshot — the OWNER machine (see {@link MachineBackupExecutor}). */
  host: string;
  paths: string[];
  tags: string[];
  /**
   * True when the snapshot carries {@link NO_VSS_TAG}: locked Windows system files are absent, so
   * this is not a restorable Windows. Surfaced, never averaged away.
   */
  vssMissing: boolean;
  /** `summary.total_bytes_processed`, when the snapshot carries a summary. */
  sizeBytes?: number;
  filesProcessed?: number;
}

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────

export class MachineBackupError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'MachineBackupError';
    this.field = field;
  }
}

/**
 * `Workstation (Windows)` → `workstation-windows`. Used for the default repo path.
 *
 * Falls back to a hash-shaped stub rather than a constant when a name has no ASCII alphanumerics
 * (`写真`, `Фото`) — the same defect `slugifyVaultName` was fixed for: one constant fallback
 * collapses every non-Latin name onto one slug, and the second such machine would be refused as a
 * duplicate repo path.
 */
export function slugifyMachineName(name: string, id = ''): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (slug.length > 0) return slug;
  const suffix = id.replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase();
  return `machine-${suffix.length > 0 ? suffix : 'unnamed'}`;
}

/** `machine-backups/workstation-windows` — the default repository path for a machine. */
export function defaultRepoPathFor(displayName: string, id = ''): string {
  return `${MACHINE_BACKUP_REPO_ROOT}/${slugifyMachineName(displayName, id)}`;
}

/**
 * Where restic keeps its local cache, following restic's own rules.
 *
 * Needed because the cache of *this very repository* sits inside the source tree on a whole-machine
 * backup: backing it up is circular, grows every run, and restores to something restic would
 * discard anyway. `undefined` when the environment gives no home to anchor it to — the caller then
 * simply emits no exclude for it rather than guessing a path that might match something real.
 */
export function defaultResticCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const explicit = env['RESTIC_CACHE_DIR'];
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim();
  if (platform === 'win32') {
    const local = env['LOCALAPPDATA'];
    return local !== undefined && local.length > 0 ? `${local}/restic` : undefined;
  }
  const home = env['HOME'];
  if (platform === 'darwin') {
    return home !== undefined && home.length > 0 ? `${home}/Library/Caches/restic` : undefined;
  }
  const xdg = env['XDG_CACHE_HOME'];
  if (xdg !== undefined && xdg.length > 0) return `${xdg}/restic`;
  return home !== undefined && home.length > 0 ? `${home}/.cache/restic` : undefined;
}

/**
 * Normalise a path for a restic `--exclude` pattern: absolute, `/`-separated, no trailing slash.
 *
 * restic accepts both separators on Windows, but emitting one shape keeps the argv assertions in
 * the tests meaningful on every platform, and `C:/pagefile.sys` is the exact form proven live by
 * `ops/seed-machine-backup.mjs`.
 */
export function excludePathFor(root: string, name = ''): string {
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '');
  return name.length === 0 ? base : `${base}/${name}`;
}

export interface MachineExcludeInput {
  sourcePaths: readonly string[];
  os: MachineOs;
  /** The machine's own extra patterns. Appended after the mandatory ones, de-duplicated. */
  excludes?: readonly string[];
  /** Emitted when known; see {@link defaultResticCacheDir}. */
  resticCacheDir?: string;
  /**
   * Which drive carries the Windows profiles (`%SystemDrive%`, normally `C:`). Gates
   * {@link WINDOWS_DUPLICATE_JUNCTION_NAMES} — those names are only junctions there, and excluding
   * them on a data volume would silently drop real files. **Omitted means "unknown", and an unknown
   * system drive excludes NOTHING** rather than guessing `C:` — a machine whose Windows lives on
   * another letter would otherwise lose real data with no error, which is the one outcome a backup
   * tool must never produce. The duplicate walk it fails to prevent costs time, not data.
   */
  systemDrive?: string;
}

/**
 * The complete `--exclude` set for a run: the mandatory ones, then the machine's own.
 *
 * Mandatory patterns are folded in **here**, not stored on the machine, for the same reason
 * `mergeExcludes` folds in `DEFAULT_EXCLUDES` for a folder pair: a machine configured before a
 * default existed still gets it, and no caller can build an argv that omits one.
 *
 * The Windows names are anchored under each source that is a drive root, because that is where they
 * live and because an unanchored `pagefile.sys` pattern would also match a user's file of that name
 * anywhere in the tree.
 */
export function mergeMachineExcludes(input: MachineExcludeInput): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (pattern: string): void => {
    const trimmed = pattern.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  if (input.os === 'windows') {
    for (const source of input.sourcePaths) {
      if (!isDriveRoot(source)) continue;
      for (const name of WINDOWS_ROOT_EXCLUDES) add(excludePathFor(source, name));
      // ONLY on the volume that carries the Windows profiles — see the note on
      // WINDOWS_DUPLICATE_JUNCTION_NAMES. Unlike WINDOWS_ROOT_EXCLUDES above (pagefile.sys,
      // $Recycle.Bin, … genuinely exist per-volume), these names are only junctions on the system
      // drive; on a data volume `D:\Documents and Settings` or `D:\Users\me\My Documents` is an
      // ordinary directory that may hold the only copy of something.
      if (!isSystemDrive(source, input.systemDrive)) continue;
      add(excludePathFor(source, 'Documents and Settings'));
      add(excludePathFor(source, 'Users/All Users'));
      add(excludePathFor(source, 'Users/Default User'));
      for (const name of WINDOWS_DUPLICATE_JUNCTION_NAMES) {
        add(excludePathFor(source, `Users/*/${name}`));
      }
      for (const path of WINDOWS_PROFILE_UNREADABLE_PATHS) {
        add(excludePathFor(source, `Users/*/${path}`));
      }
      for (const path of WINDOWS_SYSTEM_PROFILE_UNREADABLE_PATHS) {
        add(excludePathFor(source, path));
      }
    }
  }
  if (input.os === 'linux') {
    for (const source of input.sourcePaths) {
      if (!isDriveRoot(source)) continue;
      for (const name of LINUX_ROOT_EXCLUDES) add(excludePathFor(source, name));
      for (const name of LINUX_BRIDGE_SCRATCH_EXCLUDES) add(excludePathFor(source, name));
    }
  }
  if (input.resticCacheDir !== undefined && input.resticCacheDir.trim().length > 0) {
    add(excludePathFor(input.resticCacheDir));
  }
  for (const pattern of input.excludes ?? []) add(pattern);
  return out;
}

/**
 * Is this source the volume that carries the Windows profiles?
 *
 * `systemDrive` is `%SystemDrive%` as the OS reports it (`C:`), compared case-insensitively on the
 * drive letter alone. **Unknown (`undefined`) answers `false`**, so the caller excludes nothing —
 * see {@link MachineExcludeInput.systemDrive} for why guessing `C:` is the wrong default.
 */
export function isSystemDrive(source: string, systemDrive: string | undefined): boolean {
  if (systemDrive === undefined || systemDrive.trim().length === 0) return false;
  const letterOf = (p: string): string | undefined =>
    /^([A-Za-z]):/.exec(resolve(p).replace(/\\/g, '/'))?.[1]?.toUpperCase();
  const a = letterOf(source);
  const b = letterOf(systemDrive.trim());
  return a !== undefined && a === b;
}

/** `%SystemDrive%` for this process, e.g. `C:`. Absent off Windows or when the env says nothing. */
export function detectSystemDrive(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | undefined {
  if (platform !== 'win32') return undefined;
  const explicit = env['SystemDrive']?.trim();
  if (explicit !== undefined && /^[A-Za-z]:$/.test(explicit)) return explicit.toUpperCase();
  // `SystemRoot` (C:\Windows) is the fallback: it is set on every Windows install, and its drive
  // letter is by definition the system drive.
  const root = env['SystemRoot']?.trim() ?? env['windir']?.trim();
  const fromRoot = root !== undefined ? /^([A-Za-z]):/.exec(root)?.[1] : undefined;
  return fromRoot !== undefined ? `${fromRoot.toUpperCase()}:` : undefined;
}

/** True for `C:\`, `C:/`, `C:` and `/` — the shapes a whole-partition source actually takes. */
export function isDriveRoot(path: string): boolean {
  const resolved = resolve(path).replace(/\\/g, '/');
  return /^[A-Za-z]:\/?$/.test(resolved) || resolved === '/';
}

/**
 * Syntactic validation of a source path: absolute, no NUL, sane length.
 *
 * Deliberately **not** `resolveLocalDirectory` from `vaults/validation.ts`: that one refuses a
 * filesystem root, which is correct for a sync folder and exactly wrong here — capturing `C:/` is
 * the entire feature.
 */
export function normaliseSourcePath(input: unknown, field = 'sourcePaths'): string {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new MachineBackupError(field, 'A source path is required.');
  }
  const raw = input.trim();
  if (raw.includes('\0')) {
    throw new MachineBackupError(field, 'A source path cannot contain a NUL byte.');
  }
  if (raw.length > 4096) throw new MachineBackupError(field, 'Source path is too long.');
  if (!isAbsolute(raw)) {
    throw new MachineBackupError(
      field,
      `Source path must be absolute, got ${JSON.stringify(raw)} — a relative path would resolve ` +
        `against whatever directory the daemon happened to start in.`,
    );
  }
  return resolve(raw);
}

/**
 * Normalise a repository path inside the Scramble remote.
 *
 * Rejects `:` and `,` for the same reason `normaliseRemotePath` does — they are rclone remote and
 * connection-string syntax, and restic's repository string is `rclone:<remote>:<path>`, so either
 * character would silently redefine which backend the repo lives on. `..` is rejected so a machine
 * can never address anything above {@link MACHINE_BACKUP_REPO_ROOT}.
 */
export function normaliseRepoPath(input: unknown, field = 'repoPath'): string {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new MachineBackupError(field, 'A repository path is required.');
  }
  const raw = input.trim();
  if (raw.includes('\0')) throw new MachineBackupError(field, 'Repository path cannot contain a NUL byte.');
  if (raw.includes(':') || raw.includes(',')) {
    throw new MachineBackupError(
      field,
      `Repository path ${JSON.stringify(raw)} cannot contain ':' or ',' — they are rclone remote ` +
        `and connection-string syntax, and would redefine which backend the repository lives on.`,
    );
  }
  if (raw.includes('\\')) {
    throw new MachineBackupError(field, 'Repository paths are "/"-separated even on Windows.');
  }
  const segments = raw.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.some((s) => s === '..')) {
    throw new MachineBackupError(field, `Repository path ${JSON.stringify(raw)} cannot contain "..".`);
  }
  const normalised = segments.join('/');
  if (normalised !== MACHINE_BACKUP_REPO_ROOT && !normalised.startsWith(`${MACHINE_BACKUP_REPO_ROOT}/`)) {
    throw new MachineBackupError(
      field,
      `Repository path ${JSON.stringify(normalised)} must sit under ` +
        `${JSON.stringify(MACHINE_BACKUP_REPO_ROOT)}: restic stores content-addressed pack files, ` +
        `not files, so pointing it at a vault would scatter opaque blobs through folders the user ` +
        `browses in the Scramble web app.`,
    );
  }
  if (normalised === MACHINE_BACKUP_REPO_ROOT) {
    throw new MachineBackupError(
      field,
      `Repository path cannot be ${JSON.stringify(MACHINE_BACKUP_REPO_ROOT)} itself — every ` +
        `machine needs its own repository under it.`,
    );
  }
  return normalised;
}

/** True when the two source paths are equal or one contains the other. */
export function sourcePathsOverlap(a: string, b: string): boolean {
  const x = normaliseForCompare(a);
  const y = normaliseForCompare(b);
  if (x === y) return true;
  return x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/**
 * True when `path` is `ancestor` itself, or sits inside it.
 *
 * Directional, unlike {@link sourcePathsOverlap} — used to ask "does an EXCLUDE on this machine
 * already cover that path", where the two are not interchangeable: an exclude on `/mnt/nas` covers
 * `/mnt/nas/share`, but an exclude on `/mnt/nas/share` does not cover the wider `/mnt/nas`.
 */
export function pathIsWithin(path: string, ancestor: string): boolean {
  const x = normaliseForCompare(path);
  const y = normaliseForCompare(ancestor);
  return x === y || x.startsWith(`${y}/`);
}

function normaliseForCompare(path: string): string {
  const resolved = resolve(path).replace(/\\/g, '/').replace(/\/+$/, '');
  // Windows and macOS both compare paths case-insensitively; treating `C:/Users` and `c:/users` as
  // two non-overlapping sources would let restic walk the same tree twice.
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}
