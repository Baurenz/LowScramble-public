/**
 * @lowscramble/ipc — the control-API contract between the daemon and its clients (CLI + Electron
 * desktop, same-host or another tailnet device).
 *
 * Two transports, same `ControlServer`/`ControlClient`, same routing/auth:
 *  - **Unix domain socket (Linux/macOS) / named pipe (Windows)** — the default, same-host only,
 *    kernel-enforced access control, no TCP port (ADR-0004).
 *  - **TCP bound to a Tailscale tailnet IPv4 address** — for a GUI on a different tailnet device
 *    to reach a daemon elsewhere (e.g. a headless Linux server). Never `0.0.0.0`, never a plain LAN/loopback
 *    address; a bearer token is mandatory on this transport (ADR-0007).
 *
 * Pure types + a thin client; holds no secrets.
 *
 * **Design rule for this file: no secret ever crosses this boundary in either direction.** A
 * passphrase may travel *inward* on an explicit unlock/create request (it has nowhere else to
 * come from), but nothing in any response type may carry key material — only `*KeyRef` handles.
 */

import type {
  BackupRetention,
  CryptOptions,
  DirectFolderPair,
  DirectPairEvents,
  DirectPairEventsInfo,
  DirectTarget,
  FolderPair,
  MachineBackupExecutor,
  MachineBackupPhase,
  MachineBackupStopReason,
  MachineOs,
  UploadPriority,
  Vault,
  VaultEncryption,
  VaultMode,
  diag,
} from '@lowscramble/core';

export type {
  UploadPriority,
  VaultEncryption,
  DirectFolderPair,
  DirectPairEvents,
  DirectPairEventsInfo,
  DirectTarget,
};

/**
 * A direct folder pair as a client sees it: its `events` block with the remote command lines
 * redacted (see core's `redactDirectPairEvents`). Commands are write-only over the control API.
 */
export type DirectFolderPairInfo = Omit<DirectFolderPair, 'events'> & { events?: DirectPairEventsInfo };
export type {
  BackupRetention,
  MachineBackupExecutor,
  MachineBackupPhase,
  MachineBackupStopReason,
  MachineOs,
};

/**
 * Why the bridge is in the state it is in — mirrors `BridgeCondition` in
 * `@lowscramble/core`'s `BridgeSupervisor`, restated here because the contract package does not
 * depend on core.
 *
 * On the wire because `healthy: false` alone is not enough for a client to render honestly: it
 * lumps "spawned half a second ago" together with "wedged", and a client that shows both as
 * **Unhealthy** with a *Restart* button offers to abort live transfers in order to fix a bridge
 * that is merely still starting.
 */
export type BridgeConditionInfo =
  | 'stopped'
  | 'starting'
  | 'healthy'
  | 'saturated'
  | 'unreachable'
  | 'auth-failed'
  | 'logged-out'
  | 'degraded'
  | 'crash-loop'
  /**
   * The bridge is fine; Scramble's own API is answering 5xx. Nothing on this device can fix it and a
   * restart cannot help, so a client must not offer one.
   */
  | 'upstream-down';

export interface BridgeInfo {
  running: boolean;
  url: string;
  healthy: boolean;
  /** Populated when `healthy` is false: the last error the supervisor saw. */
  lastError?: string;
  /** Consecutive restarts in the current crash-loop window. */
  restarts: number;
  /**
   * Optional because a client may be driving an older daemon over the tailnet — guard at runtime
   * and fall back to `healthy`.
   */
  condition?: BridgeConditionInfo;
}

/**
 * Whether restarting the bridge could plausibly fix this condition — the single place that decides
 * whether a client offers the action.
 *
 * Restarting is destructive: it aborts in-flight transfers and burns upload allowance already
 * spent. So it is offered only where it is the actual remedy. `starting` and `saturated` are
 * working states; `auth-failed` and `logged-out` need the user, and restarting reproduces them a
 * few hundred milliseconds later, forever.
 */

export type VaultUiState = 'locked' | 'unlocked' | 'ciphertext-only';

/** Where a sync job is in its lifecycle. `conflict` is terminal-until-resolved (ADR-0005). */
export type SyncPhase =
  | 'idle'
  | 'queued'
  | 'checking'
  | 'transferring'
  | 'done'
  | 'conflict'
  /** Declined before it started — a decision is waiting for the user, nothing is broken. */
  | 'blocked'
  | 'error'
  | 'cancelled';

export interface SyncProgress {
  vaultId: string;
  /** The folder pair this job belongs to. */
  pairId: string;
  jobId: string;
  phase: SyncPhase;
  transferredBytes: number;
  totalBytes?: number;
  files: number;
  totalFiles?: number;
  errors: number;
  etaSeconds?: number;
  /** Bytes/second over the last sample window. */
  speedBps?: number;
  /** Path currently being transferred, for the GUI's activity line. */
  currentFile?: string;
  /**
   * Total size of the LOCAL folder — the denominator for overall "how much of this is over there".
   *
   * Every other figure here is per-RUN: rclone skips whatever already matches on the destination and
   * never counts it, so `transferredBytes`/`totalBytes` say nothing about the bytes already stored,
   * which is exactly what a "is this folder cloned yet" reading is about. With this, a client can
   * derive it without any new bookkeeping:
   *
   * ```
   * alreadyStored = sourceTotalBytes - totalBytes      // what this run found it did not need to send
   * storedNow     = alreadyStored + transferredBytes   // grows to sourceTotalBytes as the run finishes
   * ```
   *
   * Absent when the source could not be measured cheaply (see core's `folderSize` — an unreadable or
   * very slow path yields nothing rather than a wrong total), so a client must render the overall
   * reading as unknown rather than assume zero.
   */
  sourceTotalBytes?: number;
  /**
   * Whether {@link sourceTotalBytes} is the whole folder or a lower bound — the measuring walk is
   * time- and entry-bounded. `false` means "at least this much"; label it approximate.
   */
  sourceTotalComplete?: boolean;
}

/**
 * A file that changed on both sides between runs. Per ADR-0005 the engine NEVER picks a winner:
 * both versions are preserved and surfaced here for the user to decide.
 */
export interface SyncConflict {
  vaultId: string;
  pairId: string;
  /** Path relative to the pair's local root. */
  path: string;
  detectedAt: string; // ISO 8601
  localSize?: number;
  remoteSize?: number;
  localModified?: string; // ISO 8601
  /**
   * The bridge exposes no remote modtime (ADR-0005), so this is the *upload* time, not the
   * authoring time. The GUI must label it as such rather than presenting it as "modified".
   */
  remoteUploadedAt?: string;
}

/** Field-for-field mirror of core's `SyncPlan` — what a refused run would have uploaded. */
export interface SyncPlanInfo {
  files: number;
  bytes: number;
  /** `estimate` is an upper bound, never a measurement. Never render it as exact. */
  confidence: 'exact' | 'estimate';
  /** Net of bytes committed to runs already in flight — see {@link UploadQuotaStatus.reservedBytes}. */
  remainingBytes: number;
  budgetBytes: number;
  /** Epoch ms. Present only when waiting actually helps. */
  retryAt?: number;
  /** Present only when no amount of waiting is enough in one day. */
  daysNeeded?: number;
}

/**
 * What a client may offer for a held pair.
 *
 * **The daemon computes the list**, per pair, per hold, and `sync.decide` re-runs the same
 * computation before acting — so what is advertised and what is enforced can never drift. A client
 * renders exactly these and nothing else; inventing a fifth button gets `unsupported`.
 */
export type QuotaChoice =
  /** Pause until `plan.retryAt` and resume unattended. Needs `retryAt` AND a scheduled pair. */
  | 'wait'
  /** One run capped at today's remaining plan, then ask again. Backup-kind refusals only. */
  | 'today-only'
  /** A capped run every day until the folder fits. Backup-kind refusals only. */
  | 'daily'
  /** Stop asking. The pair stays held, stops counting as pending, and is not re-checked. */
  | 'dismiss';

/**
 * Why a pair will not make progress unaided. `undefined` is the normal case.
 *
 * A union rather than booleans: the states are mutually exclusive by construction, and a client
 * must never render two at once. **`needs-decision` is not a failure** — nothing is broken and
 * nothing was changed on either side.
 */
export type PairHold =
  | {
      kind: 'needs-decision';
      /** ISO 8601 — when the run was first declined. Survives a daemon restart. */
      since: string;
      /** One honest sentence, already written for display. */
      message: string;
      /** Absent only for a hold persisted by an older build. */
      plan?: SyncPlanInfo;
      /** Never empty — always at least `['dismiss']`. */
      choices: QuotaChoice[];
      /** Set by `dismiss`: still held, no longer counted as pending, no longer re-checked. */
      acknowledgedAt?: string;
      /** Epoch ms; the scheduler pays for one fresh estimate at or after this. */
      recheckAt?: number;
      /** True while a `daily` decision is in force for this pair. */
      staged?: boolean;
    }
  | {
      kind: 'waiting-for-quota';
      /** Epoch ms. Resumes by itself; nobody has to act. */
      until: number;
      cause: 'cap-reached' | 'you-chose-to-wait' | 'budget-spent';
      /**
       * What is still left to send, re-measured by the run that just paced itself.
       *
       * Only ever present with `cause: 'budget-spent'` — the staged case. It is what lets the row
       * count *down* ("about 2 days left" after "about 3"), which is the only visible proof that a
       * multi-day upload is progressing at all: each slice looks identical otherwise.
       */
      plan?: SyncPlanInfo;
      /** True while a standing `daily` arrangement is in force — the row offers a way to stop it. */
      staged?: boolean;
    }
  | { kind: 'parked'; needsResync: boolean };

/**
 * The daily UPLOAD allowance. Unrelated to {@link DaemonStatus.account}, which is total storage —
 * two different numbers that would be very easy to confuse in a UI.
 */
export interface UploadQuotaStatus {
  /** 70 GB, the account's rolling-24 h upload cap. */
  capBytes: number;
  /** The device's planning ceiling as a fraction of the cap. */
  ceilingFraction: number;
  /** `capBytes * ceilingFraction` — what a *planned* action may reach. */
  budgetBytes: number;
  /**
   * Uploads counted against the allowance in the current window.
   *
   * Read {@link source} before rendering this. When `source` is `'account'` it is the server's own
   * figure — every device, plus Scramble's own apps — and may be stated plainly. When it is
   * `'device-estimate'` the server figure was unavailable and this is only what *this* daemon
   * moved, i.e. a lower bound, and must be worded as one.
   */
  usedBytes: number;
  /**
   * Where {@link usedBytes} came from.
   *
   * `account` — `scramble-cli info`'s Daily Upload Quota block: authoritative, all devices.
   * `device-estimate` — the local rolling-24 h ledger, used only while the server figure is
   * missing or stale. **The difference is not cosmetic**: one is a fact, the other is a floor, and
   * a UI that presents the second as the first is guessing with the user's quota.
   */
  source: 'account' | 'device-estimate';
  /**
   * What **this device** uploaded in the last 24 h, from the local ledger — always present, even
   * when `source` is `'account'`.
   *
   * Kept alongside the account total precisely so a client can show the split: this machine's
   * share, and by subtraction everything else on the account. That is the only attribution the
   * server figure cannot give, and the only one the ledger can.
   */
  thisDeviceBytes: number;
  /** Bytes committed to runs in flight. In-memory; never survives a restart. */
  reservedBytes: number;
  /** `max(0, budgetBytes - usedBytes - reservedBytes)`. */
  remainingBytes: number;
  /**
   * Epoch ms the allowance next frees up. From the server's own "Reset in" when
   * {@link source} is `'account'`, otherwise the ledger's oldest-bucket estimate.
   */
  nextResetAt: number;
}

/** Per-folder-pair status — one row in the GUI's vault detail view. */
export interface FolderPairStatus {
  pairId: string;
  localPath: string;
  remoteSubpath: string;
  mode: VaultMode;
  enabled: boolean;
  /**
   * Who gets the day's upload allowance first. Absent means `normal`.
   *
   * On the status wire and not only on `FolderPair` because the edit dialog has to show the
   * *current* value to let the user change it, and the GUI never fetches raw folder pairs.
   */
  uploadPriority?: UploadPriority;
  /**
   * True while this folder is under a standing "send a slice a day" arrangement.
   *
   * **On the pair, not only inside {@link PairHold}.** Staging outlives any particular hold: the
   * moment a slice starts, the hold that asked the question is cleared, and if that slice then
   * fails for an ordinary reason (bridge down, network) there is no hold at all — so a hold-only
   * flag made the arrangement invisible exactly when the user most needed to know it was still in
   * force, and left "stop sending it daily" unreachable. Observed live, 2026-07-27.
   */
  staged?: boolean;
  progress?: SyncProgress;
  /** `cancelled`: stopped deliberately (user, vault lock, shutdown) — `ok: false`, but not a fault. */
  lastSync?: { at: string; ok: boolean; summary: string; cancelled?: boolean };
  conflictCount: number;
  /** True until the first successful `bisync --resync` baseline exists for this pair. */
  needsResync: boolean;
  /**
   * Set when the pair will not run again unaided.
   *
   * Deliberately NOT derived from `lastSync.ok`: a declined run is not a failed one, and it must
   * survive a reconnect — `progress` is transient and is wiped when the client reconnects, so a
   * refusal that only lived there would vanish the moment the window was reopened.
   */
  hold?: PairHold;
  /** Epoch ms of the next scheduled attempt, when one exists. */
  nextRunAt?: number;
}

export interface VaultStatus {
  id: string;
  name: string;
  state: VaultUiState;
  /**
   * ADR-0014. The GUI needs this to tell "unlocked because you typed the passphrase" apart from
   * "there is no passphrase" — the same `state` for two very different things.
   */
  encryption: VaultEncryption;
  scrambleRemotePath: string;
  folders: FolderPairStatus[];
  lastSync?: { at: string; ok: boolean; summary: string };
  /** Sum over folder pairs, so the GUI's vault card needs no client-side aggregation. */
  totalConflicts: number;
}

/**
 * Per-folder-pair status for a {@link DirectTarget} — the direct-sync counterpart to
 * {@link FolderPairStatus}. Deliberately smaller: a direct pair has no crypt/lock state, no quota
 * hold, and no upload-priority (there is no shared allowance to order against) — but, like a vault
 * pair, it may be two-way (`mode: 'sync'`) and so can carry a bisync baseline and a scheduled
 * `nextRunAt`.
 */
export interface DirectFolderPairStatus {
  pairId: string;
  targetId: string;
  localPath: string;
  remoteSubpath: string;
  mode: VaultMode;
  enabled: boolean;
  excludes: string[];
  progress?: SyncProgress;
  /** Epoch ms of the next scheduled attempt, when one exists. Mirrors `FolderPairStatus.nextRunAt`. */
  nextRunAt?: number;
  /**
   * Set on every attempt, success or failure — so a failed last run is visible, not hidden.
   *
   * `cancelled` marks a run that was stopped deliberately. It has `ok: false` (nothing completed)
   * but is not a fault, and must not be rendered as one.
   */
  lastSync?: { at: string; ok: boolean; summary: string; cancelled?: boolean };
  /**
   * The local folder ROOT's own mtime — a cheap O(1) approximation of "last locally changed", not a
   * recursive newest-file scan (too expensive to run on every status poll for a folder the size of
   * `PRIMARY_SHARE`). On most filesystems this bumps when an entry is added/removed/renamed
   * directly inside the folder, but not necessarily for a content change several levels deep.
   */
  localLastModified?: string; // ISO 8601
  /**
   * The pair's event-triggered sync config, when it has one — commands redacted to flags.
   * Absent = timer-driven as before.
   */
  events?: DirectPairEventsInfo;
  /**
   * Live state of the pair's event machinery — present only while it runs (auto-sync on, pair
   * enabled, `events` set). `hints` is the ssh hint session; `pendingRerun` means changes arrived
   * during the current run and one follow-up run is queued.
   */
  eventState?: {
    watching: boolean;
    hints?: 'connecting' | 'connected' | 'waiting' | 'stopped';
    pendingRerun: boolean;
  };
}

/** One {@link DirectTarget}, with live status for each of its folder pairs. */
export interface DirectTargetStatus extends DirectTarget {
  folders: DirectFolderPairStatus[];
}

// ── machine backups (restic restore points — see core's backup/types.ts) ──────────────────────

/**
 * One machine's backup configuration, as a client sees it.
 *
 * Mirrors core's `MachineBackup` minus the runtime fields, which live on
 * {@link MachineBackupStatus} instead — the same split as `DirectTarget` vs `DirectTargetStatus`.
 */
export interface MachineBackupInfo {
  id: string;
  displayName: string;
  os: MachineOs;
  /** restic repository path inside the Scramble remote, e.g. `machine-backups/workstation-windows`. */
  repoPath: string;
  sourcePaths: string[];
  /** The machine's own extra patterns. The mandatory ones are added by the daemon at run time. */
  excludes: string[];
  /**
   * The pause switch. Off = no run is started; a run in flight is stopped.
   *
   * It **resumes** rather than restarting: restic keeps every pack it already uploaded, so a client
   * must present this as "pause", never as "cancel and start over".
   */
  enabled: boolean;
  dailyBudgetBytes: number;
  /** Stop when the ACCOUNT reports this little of the daily allowance left. */
  reserveBytes: number;
  /** Whole minutes before the quota reset during which spending down to `burstReserveBytes` is allowed; absent/0 = off. */
  burstWindowMinutes?: number;
  /** Floor that still holds inside the burst window; absent = core's settled minimum reserve. */
  burstReserveBytes?: number;
  retention: BackupRetention;
  executor: MachineBackupExecutor;
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
}

/**
 * How far the first, still-incomplete capture has got.
 *
 * **Never a protection reading.** Until the first run completes there is no snapshot and nothing can
 * be restored, so this figure answers "how long until there is one", not "how safe am I".
 */
export interface MachineSeedProgress {
  /**
   * Repository bytes written by runs that reached restic's final summary — **exact, and usually
   * stuck at 0 during a paced seed**.
   *
   * `summary.data_added_packed` is the only figure restic ever gives for "bytes uploaded", and an
   * interrupted run prints no summary at all. Every night of a quota-braked seed is interrupted, so
   * this stays 0 for the whole fortnight. It is kept because when it does move it is the one exact
   * upload number there is — but it is **not** the seed's progress reading, and a client must never
   * render it as one. {@link capturedBytes} is.
   */
  uploadedBytes: number;
  /**
   * ESTIMATE — how much of the machine is already in the repository, in SOURCE bytes.
   *
   * The honest numerator for "how far has the first copy got", and the one that actually moves:
   * everything restic had walked when a run stopped is in the repository (packs and index survive
   * an interrupt — that is what makes the pacing lossless), so the walk's high-water mark answers
   * the question that {@link uploadedBytes} cannot. Same unit as {@link estimatedTotalBytes}, which
   * is the other half of why it and not `uploadedBytes` belongs in that ratio.
   *
   * Far fewer bytes than this actually left the machine — dedup and compression sit in between — so
   * it must never be shown as bytes uploaded or as allowance spent.
   */
  capturedBytes?: number;
  /**
   * ESTIMATE, and it must be labelled as one wherever it is shown. Compression and dedup mean
   * stored bytes ≠ source bytes, and the true figure is only known when the first snapshot lands.
   */
  estimatedTotalBytes?: number;
  /** Whole days of allowance still needed at this machine's budget, when it can be computed. */
  daysNeeded?: number;
}

/** Is the connection the daemon uploads over one a person pays for by the gigabyte? */
export interface NetworkCostInfo {
  kind: 'metered' | 'unmetered' | 'unknown';
  source: 'windows-cost' | 'networkmanager' | 'tether-heuristic' | 'user-override' | 'none';
  network?: string;
  adapter?: string;
  /** One sentence for a person; never contains anything secret. */
  detail: string;
  /** Epoch ms of the reading. */
  observedAt: number;
}

/** The connection reading plus the person's standing answer. */
export interface NetworkGateInfo {
  cost: NetworkCostInfo;
  /** ISO time of the last reading that was not metered. */
  lastUnmeteredAt?: string;
  /** ISO time the current metered stretch began. */
  meteredSince?: string;
  /** Set while "back up anyway" is in force. */
  allowance?: { grantedAt: string; expiresAt: string; capBytes?: number };
  /** The person said "keep waiting": no new question before this ISO time. */
  snoozedUntil?: string;
  /** Metered for 48 h with no answer in force — a client should ask now. */
  needsDecision: boolean;
}

/**
 * Why a machine will not make progress unaided. `undefined` is the normal case.
 *
 * A union rather than booleans, same as {@link PairHold}: the states are mutually exclusive and a
 * client must never render two at once. Only `error` is a fault.
 */
export type MachineBackupHold =
  /** The user turned it off — travel, mobile data. Nothing is wrong. */
  | { kind: 'paused' }
  /** Resumes by itself; nobody has to act. */
  | { kind: 'waiting-for-quota'; until: number; cause: 'reserve-reached' | 'budget-spent' }
  /**
   * The account's own allowance figure could not be read, so the run was **refused**.
   *
   * Deliberately a hold rather than a best-effort run: without the server's number there is no
   * brake, and an unbraked run walks into `DailyUploadQuotaExceeded` — a non-retryable 403 that
   * would also take the vault syncs down with it for the rest of the window.
   */
  | { kind: 'quota-unreadable'; message: string }
  /**
   * The connection is one a person pays for by the gigabyte (a phone hotspot, a connection Windows
   * marks metered), so nothing is uploaded. Resumes by itself when an unlimited connection is back.
   *
   * `needsDecision` turns true once no unlimited connection has been seen for 48 h: from then on a
   * client should ask the person how to back up (`network.decide`) instead of waiting in silence.
   */
  | {
      kind: 'metered';
      /** ISO time the daemon first saw this metered stretch. */
      since: string;
      network?: string;
      adapter?: string;
      /** ISO time of the last reading that was NOT metered; absent when none was ever seen. */
      lastUnmeteredAt?: string;
      needsDecision: boolean;
    }
  | { kind: 'error'; since: string; message: string };

/** A live progress frame for a machine backup. Transient — wiped on reconnect, like `SyncProgress`. */
export interface MachineBackupProgressInfo {
  machineId: string;
  runId: string;
  phase: MachineBackupPhase;
  filesDone: number;
  totalFiles?: number;
  /**
   * SOURCE bytes restic has walked — **not** bytes uploaded. Dedup and compression sit between the
   * two, so this must never be presented as quota spent.
   */
  bytesDone: number;
  totalBytes?: number;
  /** 0–1, restic's own figure. */
  percentDone?: number;
  currentFile?: string;
  errors: number;
  etaSeconds?: number;
  /** Sample of paths that could not be read this run, most recent last. `errors` is the true count. */
  unreadable?: string[];
}

/** The most recent run. `ok: false` with `stopped` set is a pause, not a failure. */
export interface MachineBackupRunInfo {
  id: string;
  startedAt: string; // ISO 8601
  finishedAt?: string; // ISO 8601
  phase: MachineBackupPhase;
  ok: boolean;
  /** Ended early on purpose (pause, quota brake, shutdown). Must not be painted as a fault. */
  stopped?: MachineBackupStopReason;
  /** Present only when a snapshot was actually committed. */
  snapshotId?: string;
  /** Bytes written into the repository — the closest restic gets to "uploaded". */
  uploadedBytes?: number;
  /** A snapshot exists, but some files could not be read (locked Windows files without VSS). */
  incomplete?: boolean;
  errors: number;
  message: string;
  /** Sample of paths that could not be read this run, most recent last. `errors` is the true count. */
  unreadable?: string[];
  /** Mount points (an unplugged disk) that were not mounted and are NOT in this restore point. A warning, not a failure. */
  skippedMounts?: string[];
}

/** One dated restore point — a row in the "which days can I go back to" list. */
export interface RestorePointInfo {
  id: string;
  /** First 8 hex chars — what restic itself shows and what a user would type. */
  shortId: string;
  at: string; // ISO 8601
  /** Hostname stamped into the snapshot: the OWNER machine, not whichever daemon ran restic. */
  host: string;
  tags: string[];
  /**
   * The snapshot was taken without a VSS filesystem snapshot, so every file Windows held open is
   * missing from it. It is a real backup of everything readable and **not a restorable Windows** —
   * a client must show the difference rather than listing it as an ordinary restore point.
   */
  vssMissing: boolean;
  /** Windows dropped the shadow copy during this run, so files are missing from it. Absent = no. */
  damaged?: true;
  /** Source bytes in the snapshot, when it carries a summary. */
  sizeBytes?: number;
  filesProcessed?: number;
}

/**
 * One entry inside a restore point, as `restic ls` reports it.
 *
 * Carries BOTH spellings of the path on purpose. `path` is restic's own form (`/C/Users/me/x`)
 * and is the only thing that may be sent back in a restore request — restic rejects anything else
 * outright. `displayPath` is the same location written the way the user knows it
 * (`C:\Users\me\x`) and exists so a client never has to reconstruct one from the other and get
 * it subtly wrong.
 */
export interface SnapshotEntryInfo {
  /** restic's own path. Send THIS back in `backup.restore`, never `displayPath`. */
  path: string;
  /** The same location, written for a human. Display only. */
  displayPath: string;
  name: string;
  kind: 'file' | 'dir' | 'link' | 'other';
  sizeBytes?: number;
  modifiedAt?: string;
}

/** Live progress of a restore. Transient — deleted the moment the restore settles. */
export interface RestoreProgressInfo {
  machineId: string;
  restoreId: string;
  phase: 'queued' | 'restoring' | 'done' | 'stopped' | 'error';
  filesDone: number;
  totalFiles?: number;
  bytesDone: number;
  totalBytes?: number;
  /** 0–1, restic's own figure. */
  percentDone?: number;
  /** Entries left alone because the target already held them identically. */
  filesSkipped?: number;
  errors: number;
  /** Sample of paths that could not be written. `errors` is the true count. */
  failed?: string[];
  /** Nothing was written — this was a preflight. */
  dryRun?: boolean;
}

/**
 * How a restore ended.
 *
 * Held in daemon memory only, never persisted: a restore is an interactive act with a human in
 * front of it, and inventing a durable record of one would imply a history this feature does not
 * keep. A daemon restart forgets it, which is honest — the files it wrote are still on disk.
 */
export interface RestoreRunInfo {
  restoreId: string;
  snapshotId: string;
  /** Absolute directory on the executing daemon that restic extracted into. */
  target: string;
  startedAt: string; // ISO 8601
  finishedAt?: string; // ISO 8601
  ok: boolean;
  /** Files came back, but some entries errored. */
  incomplete: boolean;
  /** Nothing was written — this was a `--dry-run` preflight. */
  dryRun: boolean;
  restoredFiles?: number;
  restoredBytes?: number;
  skippedFiles?: number;
  totalBytes?: number;
  errors: number;
  failed?: string[];
  /** One line, already written for display. */
  message: string;
}

/** One machine, with everything a client needs to render its card. */
/** What a restore test proved, lowest rung first. See core's `backup/proof.ts` for the rules. */
export type ProofTier = 'readable' | 'restored' | 'booted' | 'drilled';

/** `untested` — nothing passed or failed yet · `fresh` — inside budget · `stale` — past it · `failed` — an open failure. */
export type ProofState = 'untested' | 'fresh' | 'stale' | 'failed';

export interface RestoreProofSummary {
  state: ProofState;
  /** Highest tier with a passing result. Absent while `untested`, or when only failures exist. */
  tier?: ProofTier;
  /** ISO 8601 — when that result ran (stamped by the daemon that recorded it). */
  provenAt?: string;
  /** The restore point it was about. */
  snapshotId?: string;
  /** Restore points taken after the proven one: above zero reads "proven on an older point". */
  newerPoints?: number;
  ageDays?: number;
  /** The failure that is still open, when `state` is `failed`. */
  failure?: { tier: ProofTier; at: string; message: string };
}

/** One test result a client reports. The daemon stamps the time; nothing here can set it. */
export interface RestoreProofReport {
  tier: ProofTier;
  ok: boolean;
  /** Required when `ok`: the restore point that was tested (8–64 lowercase hex). */
  snapshotId?: string;
  /** One line for display (control characters are flattened, 300 characters at most). */
  message: string;
  /** Who ran the test; informational and self-reported. */
  reporter?: string;
}

export interface MachineBackupStatus extends MachineBackupInfo {
  /** Hostname of the daemon that actually runs restic for this machine. */
  executedBy: string;
  /**
   * The single red/green reading, and the reason this is not a percentage.
   *
   * `none` means **nothing can be restored** — not "partly protected". An interrupted run commits
   * no snapshot however many bytes it uploaded, so a client must say so plainly ("No restore point
   * yet — this machine cannot be recovered") and show {@link seed} separately as the estimate it is.
   */
  protection: 'none' | 'protected';
  /** When this machine first became recoverable at all. Absent while `protection` is `none`. */
  firstSnapshotAt?: string;
  latestRestorePoint?: RestorePointInfo;
  /** How many restore points the repository holds, when it has been listed. */
  restorePoints?: number;
  /** Present while the first capture is still incomplete. */
  seed?: MachineSeedProgress;
  progress?: MachineBackupProgressInfo;
  lastRun?: MachineBackupRunInfo;
  /**
   * How the last retention pass (`restic forget`) went.
   *
   * On the wire because a retention failure is invisible everywhere else: `forget` runs after the
   * snapshot is already committed, so the card reads "Protected" while the policy that decides
   * which days are reachable may not have run for weeks. Verified live 2026-09-07 — a stale
   * exclusive lock had failed every pass on one machine for fourteen days, logged as a `warn` and
   * surfaced nowhere. Not a `hold`: nothing needs to stop and nobody must act.
   */
  lastRetention?: { at: string; ok: boolean; message: string };
  /**
   * Was a restore point of this machine ever TESTED, and how recently? Absent on an older daemon —
   * a client must read that as "unknown", never as "untested" and never as green.
   */
  proof?: RestoreProofSummary;
  hold?: MachineBackupHold;
  /** Epoch ms of the next scheduled attempt, when one exists. */
  nextRunAt?: number;
  /**
   * A restore running right now, on the daemon that owns this machine.
   *
   * In `status` as well as on the event stream for the same reason `progress` is: the renderer's
   * live map is wiped on reconnect, and reopening the window during a two-hour restore must not
   * make it look like nothing is happening.
   */
  restore?: RestoreProgressInfo;
  /** How the most recent restore ended. In-memory only — see {@link RestoreRunInfo}. */
  lastRestore?: RestoreRunInfo;
}

/**
 * The one place that decides whether a machine's card is red or green.
 *
 * A function rather than a field comparison at each call site, for the reason the whole feature
 * exists: every other tempting signal — bytes uploaded, a recent successful-looking run, a seed
 * percentage — can be true while nothing is restorable.
 */

export interface MachineBackupCreateInput {
  displayName: string;
  os: MachineOs;
  /** Omit to derive `machine-backups/<slug>` from the display name. */
  repoPath?: string;
  sourcePaths: string[];
  excludes?: string[];
  /** Default true. */
  enabled?: boolean;
  dailyBudgetBytes?: number;
  reserveBytes?: number;
  burstWindowMinutes?: number;
  burstReserveBytes?: number;
  retention?: BackupRetention;
  /** Omit for `{ kind: 'self' }` — every daemon backs up itself. */
  executor?: MachineBackupExecutor;
}

/**
 * Everything a client may change after creation.
 *
 * `repoPath` and `os` are absent on purpose: both describe restic's existing state rather than a
 * preference, and changing either strands or misreads the restore points already in the repository.
 */
export interface MachineBackupPatch {
  displayName?: string;
  sourcePaths?: string[];
  excludes?: string[];
  /** The pause switch — see {@link MachineBackupInfo.enabled}. */
  enabled?: boolean;
  dailyBudgetBytes?: number;
  reserveBytes?: number;
  burstWindowMinutes?: number;
  burstReserveBytes?: number;
  retention?: BackupRetention;
  executor?: MachineBackupExecutor;
}

export type DaemonHealth = 'starting' | 'ready' | 'degraded' | 'logged-out';

/**
 * WHICH build an artefact actually is — the answer a bare version number cannot give.
 *
 * Every workspace in this repo now carries the SAME version (one release, one number), which is
 * exactly what makes this necessary: `0.3.0` is no longer enough to tell two builds apart, and the
 * daemon on the far end of a tailnet connection is very often a different build of the same
 * version than the GUI driving it.
 *
 * Written by `scripts/build-stamp.mjs` into the artefact at build time and read back at runtime —
 * never a literal in source, which would say whatever someone last remembered to type, and never
 * `Date.now()` at import, which answers "when did this process start".
 */
export interface BuildStamp {
  /**
   * The full git commit sha this artefact was built from, or `'unknown'` when git could not be
   * consulted at build time (a source tarball, no git on PATH). Full, not shortened: a client may
   * abbreviate it for display, but only the full sha is unambiguous enough to check out.
   */
  commit: string;
  /** ISO 8601, UTC — the instant the build ran. */
  builtAt: string;
  /**
   * The working tree had uncommitted changes at build time, so {@link commit} alone does not
   * describe this build. Absent rather than `false` when the tree was clean.
   */
  dirty?: boolean;
}

export interface DaemonStatus {
  version: string;
  /**
   * Which build {@link version} actually is. Optional in three real situations, all of which a
   * client must render as "unstamped" rather than treat as an error: an OLDER daemon reached over
   * the tailnet does not send the field at all, a build produced without the generator has no
   * stamp, and a corrupt stamp file is dropped rather than trusted. Guard at runtime.
   */
  build?: BuildStamp;
  health: DaemonHealth;
  /** Hostname of the machine the daemon runs on — the GUI may be on a different one. */
  host: string;
  platform: NodeJS.Platform;
  /** Whether a Scramble session is present and usable. */
  loggedIn: boolean;
  account?: { email: string; plan?: string; usedBytes?: number; quotaBytes?: number };
  /**
   * The daily upload allowance. Optional because a client may be driving an older daemon over the
   * tailnet — guard at runtime, do not assume.
   */
  upload?: UploadQuotaStatus;
  bridge: BridgeInfo;
  rclone: { running: boolean; version?: string; rcUrl?: string };
  vaults: VaultStatus[];
  /**
   * SSH-reachable machines this device syncs straight to — no Scramble Cloud involved. Optional
   * because a client may be driving an older daemon over the tailnet — guard at runtime.
   */
  directTargets?: DirectTargetStatus[];
  /**
   * Whole machines this daemon captures into a restic repository. Optional for the same reason as
   * {@link directTargets} — guard at runtime; an older daemon over the tailnet simply omits it, and
   * a client must degrade to "this daemon does not do machine backups" rather than throwing.
   */
  machineBackups?: MachineBackupStatus[];
  /** Set when `health` is `degraded`. */
  issues: string[];
}

/** One entry in the daemon's rolling activity log — the GUI's "Recent activity" feed. */
export interface ActivityEntry {
  id: string;
  at: string; // ISO 8601
  level: 'info' | 'warn' | 'error';
  vaultId?: string;
  pairId?: string;
  message: string;
}

/** A directory entry returned by `fs.list` — used by the GUI's remote folder picker. */
export interface FsEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  /** False when the daemon cannot read the entry (permissions) — GUI greys it out. */
  readable: boolean;
}

export interface VaultCreateInput {
  name: string;
  /** Omit to let the daemon derive one from `name`. */
  scrambleRemotePath?: string;
  defaultMode: VaultMode;
  /**
   * ADR-0014. Omit for `scramble` — Scramble Cloud's own end-to-end encryption, no passphrase.
   * `passphrase` adds our own `rclone crypt` layer on top and then requires {@link passphrase}.
   */
  encryption?: VaultEncryption;
  /** Only meaningful with `encryption: 'passphrase'`. */
  crypt?: Partial<CryptOptions>;
  /**
   * Passphrase the vault's crypt key is derived from. **Required with `encryption: 'passphrase'`
   * and rejected otherwise.** Travels inward only, is stored via `SecretStore`, and is never
   * echoed back in any response.
   */
  passphrase?: string;
}

export interface VaultPatch {
  name?: string;
  defaultMode?: VaultMode;
  scheduleIntervalSeconds?: number;
}

export interface FolderAddInput {
  vaultId: string;
  localPath: string;
  /** Omit to derive from the local folder's basename. */
  remoteSubpath?: string;
  /** Omit to inherit the vault's `defaultMode`. */
  mode?: VaultMode;
  excludes?: string[];
  uploadPriority?: UploadPriority;
}

export interface FolderPatch {
  mode?: VaultMode;
  enabled?: boolean;
  excludes?: string[];
  remoteSubpath?: string;
  /** Who gets the day's upload allowance first. See core's `FolderPair.uploadPriority`. */
  uploadPriority?: UploadPriority;
}

export interface DirectTargetCreateInput {
  displayName: string;
  host: string;
  sshUser: string;
  /** Omit for 22. */
  port?: number;
  sshKeyPath: string;
  knownHostsFile?: string;
  /** Omit for the SFTP session's own root. */
  defaultRemoteBasePath?: string;
  /**
   * Files sent at once. Omit for rclone's default (4).
   *
   * Lower is faster against a NAS with one spinning disk — see core's `DirectTarget.transfers`.
   */
  transfers?: number;
  /** See core's `DirectTarget.localMirrorUnc`. */
  localMirrorUnc?: string;
}

export interface DirectTargetPatch {
  displayName?: string;
  host?: string;
  sshUser?: string;
  /** `null` clears back to the default (22). */
  port?: number | null;
  sshKeyPath?: string;
  /** `null` clears it. */
  knownHostsFile?: string | null;
  defaultRemoteBasePath?: string;
  /** `null` clears it back to rclone's default. */
  transfers?: number | null;
  /** `null` clears it. See core's `DirectTarget.localMirrorUnc`. */
  localMirrorUnc?: string | null;
}

export interface DirectFolderAddInput {
  targetId: string;
  localPath: string;
  /** Omit to derive from the local folder's basename. */
  remoteSubpath?: string;
  /** Omit for `'backup'` (one-way) — the historical default. */
  mode?: VaultMode;
  excludes?: string[];
  enabled?: boolean;
}

export interface DirectFolderPatch {
  enabled?: boolean;
  excludes?: string[];
  remoteSubpath?: string;
  mode?: VaultMode;
  /**
   * Event-triggered sync (`{ watchLocal?, hints?, afterChange?, safetyIntervalSec? }`). Validated
   * strictly by the daemon — unknown keys are `bad_request`. `null` removes the block.
   * A patch that carries `hints.command` or `afterChange.command` (a remote command line) is
   * accepted over the LOCAL socket/pipe only; over the tailnet TCP listener it is `unauthorized`
   * (ADR-0007). Responses never echo commands back.
   */
  events?: DirectPairEvents | null;
}

/**
 * A partial write to {@link DeviceSettings}. **Every field the daemon is willing to persist is
 * listed here, and a field the daemon does NOT know is refused** (`bad_request`, naming it) rather
 * than dropped — an accepted-but-ignored write is worse than a rejection, because the caller has no
 * way to tell the difference from a successful one. Adding a settable field means adding it here,
 * to `settingsPatch()`'s allowlist in the daemon's `handler.ts`, and to `Daemon.patchSettings` —
 * all three, or the field is not settable.
 */
export interface DeviceSettingsPatch {
  deviceName?: string;
  bandwidthKiBps?: number | null;
  autoSyncEnabled?: boolean;
  launchAtLogin?: boolean;
  /**
   * How much of the daily upload cap a *planned* run may consume, 0.05–1.
   *
   * The GUI's "size of a day" slider. Device-local: it describes this machine's appetite, and
   * lowering it does not stop another device from spending the same account-wide allowance.
   * Clamped by the daemon rather than trusted — a hand-sent `0` would make every run refuse itself.
   */
  quotaCeilingFraction?: number;
  /**
   * Absolute path to the rclone binary; `null` (or `''`) clears it and resolves via `PATH`.
   *
   * Takes effect on the next daemon start — see {@link ControlResultMap}`['settings.set']`'s
   * `restartRequired`. The long-lived `rclone rcd` child and both `SyncEngine`s are handed this
   * path when they are constructed, and rclone reads its environment once, at exec (ADR-0010).
   */
  rclonePath?: string | null;
  /**
   * Absolute path to the `scramble-cli` binary; `null` (or `''`) clears it and resolves via `PATH`.
   * Restart-scoped for the same reason as {@link DeviceSettingsPatch.rclonePath}: the WebDAV bridge
   * is a supervised long-lived child spawned from this path at daemon start.
   */
  scrambleCliPath?: string | null;
  /**
   * Absolute path to the restic binary, for machine backups; `null` (or `''`) resolves via `PATH`.
   *
   * Unlike the two above this one applies **immediately** — restic is a one-shot spawned per run,
   * so the next run picks it up. That matters: a daemon that cannot find restic at all reports
   * "restic could not be started", and needing a restart (or a user-level env var) to fix the very
   * setting that fixes it is a trap.
   */
  resticPath?: string | null;
}

/** Requests the daemon accepts. Interactive steps (2FA) are handled out-of-band by the daemon. */
export type ControlRequest =
  // ── status & session ───────────────────────────────────────────────────────
  | { op: 'status' }
  | { op: 'login'; email: string; password: string }
  | { op: 'login.verify'; code: string }
  | { op: 'logout' }
  // ── vaults ─────────────────────────────────────────────────────────────────
  | { op: 'vault.list' }
  | { op: 'vault.create'; input: VaultCreateInput }
  | { op: 'vault.update'; vaultId: string; patch: VaultPatch }
  /**
   * `deleteRemote: true` destroys the vault's ciphertext in Scramble Cloud. The GUI must require
   * an explicit typed confirmation before ever sending that.
   */
  | { op: 'vault.delete'; vaultId: string; deleteRemote: boolean }
  | { op: 'vault.unlock'; vaultId: string; passphrase: string }
  | { op: 'vault.lock'; vaultId: string }
  // ── folder pairs ───────────────────────────────────────────────────────────
  | { op: 'folder.add'; input: FolderAddInput }
  | { op: 'folder.update'; vaultId: string; pairId: string; patch: FolderPatch }
  | { op: 'folder.remove'; vaultId: string; pairId: string }
  // ── sync ───────────────────────────────────────────────────────────────────
  | { op: 'sync.now'; vaultId: string; pairId?: string }
  | { op: 'sync.cancel'; vaultId: string; pairId?: string }
  /** Re-establish the bisync baseline (`--resync`). Required on first run and after an abort. */
  | { op: 'sync.resync'; vaultId: string; pairId: string }
  /**
   * Answer a {@link PairHold} of kind `needs-decision`.
   *
   * Refused with `unsupported` unless `choice` is in that hold's own `choices` — the GUI presents,
   * the daemon decides. A client that hard-codes a choice is rejected, not obeyed.
   */
  | { op: 'sync.decide'; vaultId: string; pairId: string; choice: QuotaChoice }
  /**
   * End a standing `daily` arrangement. Idempotent; does nothing if the pair is not staged.
   *
   * Deliberately its own op rather than a `sync.decide` choice: `decide` answers an open question,
   * and a staged pair has none — the question was answered, which is why it is staged.
   */
  | { op: 'sync.unstage'; vaultId: string; pairId: string }
  // ── direct sync targets (no Scramble Cloud involved — see core's direct/types.ts) ─────────────
  | { op: 'direct.target.list' }
  | { op: 'direct.target.create'; input: DirectTargetCreateInput }
  | { op: 'direct.target.update'; targetId: string; patch: DirectTargetPatch }
  | { op: 'direct.target.remove'; targetId: string }
  | { op: 'direct.folder.add'; input: DirectFolderAddInput }
  | { op: 'direct.folder.update'; targetId: string; pairId: string; patch: DirectFolderPatch }
  | { op: 'direct.folder.remove'; targetId: string; pairId: string }
  | { op: 'direct.sync.now'; targetId: string; pairId?: string }
  | { op: 'direct.sync.cancel'; targetId: string; pairId?: string }
  /** Re-establish a two-way (`mode: 'sync'`) direct pair's bisync baseline. See `sync.resync`. */
  | { op: 'direct.sync.resync'; targetId: string; pairId: string }
  // ── machine backups (restic restore points — see core's backup/types.ts) ──────────────────────
  | { op: 'backup.list' }
  | { op: 'backup.create'; input: MachineBackupCreateInput }
  /** Also the pause switch: `patch.enabled`. See {@link MachineBackupInfo.enabled}. */
  | { op: 'backup.update'; machineId: string; patch: MachineBackupPatch }
  /**
   * Record that a restore point of this machine was tested (or that a test failed) — what the card's
   * "tested" line is made of. Sent by `lowscramble verify --record` from whichever host did the test,
   * to the daemon that owns the machine. Same trust level as `settings.set`: the bearer token.
   */
  | { op: 'backup.proof'; machineId: string; proof: RestoreProofReport }
  /**
   * Forget the machine's configuration. **The restic repository is left intact** — its snapshots
   * are the only thing that can bring the machine back, so removing a row from a list must never
   * destroy them. Deleting a repository is a separate, explicit act.
   */
  | { op: 'backup.remove'; machineId: string }
  | { op: 'backup.now'; machineId: string }
  /** What the daemon knows about the connection it uploads over, and what the person decided. */
  | { op: 'network.status' }
  /**
   * The person's answer to "this connection is metered" (see {@link MachineBackupHold} `metered`).
   * `allow` lets machine backups run over the metered connection for 12 h, optionally capped at
   * `capBytes` of upload per run; `wait` keeps waiting and asks again in 24 h; `trust-network`
   * remembers the current network as never-metered — and `expectedNetwork` (the name the person saw)
   * must still match, or the answer is refused with `conflict`.
   */
  | { op: 'network.decide'; choice: 'allow' | 'wait' | 'trust-network'; capBytes?: number; expectedNetwork?: string }
  /**
   * Stop the run in flight. Cheap and lossless: restic commits no snapshot but keeps every pack it
   * uploaded, so the next run resumes from there.
   */
  | { op: 'backup.cancel'; machineId: string }
  /**
   * List the machine's restore points.
   *
   * Costs a repository listing over the single-core bridge, so a client asks for it when the user
   * opens the panel — not on every status poll.
   */
  | { op: 'backup.restorePoints'; machineId: string; limit?: number }
  /**
   * List what is inside one restore point, one directory at a time.
   *
   * `path` is a directory to look inside — OS spelling or restic's own; the daemon translates. Left
   * out, the listing starts at the snapshot root. Deliberately NOT recursive: a whole-partition
   * snapshot holds millions of entries, and a client that asked for all of them would hang on a
   * repository listing over the single-core bridge.
   */
  | { op: 'backup.browse'; machineId: string; snapshotId: string; path?: string; limit?: number }
  /**
   * Restore from a restore point into a directory the user chose.
   *
   * **`target` is a path on the daemon that owns the machine**, not on the machine showing the GUI
   * — the same rule every machine-backup op follows, and the reason a restore needs no key to
   * travel: each repository's passphrase stays on the device that wrote it.
   *
   * The daemon refuses a target that is not an empty or non-existent directory unless
   * `allowNonEmpty` is set, because restic reconstructs the full source tree underneath it and
   * would otherwise overwrite whatever is already there. `dryRun` writes nothing at all and reports
   * what the real run would do — verified live, the target is left untouched.
   */
  | {
      op: 'backup.restore';
      machineId: string;
      snapshotId: string;
      target: string;
      /** Restore only these paths. Absent or empty restores the whole snapshot. */
      include?: string[];
      dryRun?: boolean;
      /** Re-read every restored file and check it against the repository. Slower; worth it on a real recovery. */
      verify?: boolean;
      /** Proceed even though the target directory already holds files. */
      allowNonEmpty?: boolean;
    }
  /** Stop the restore in flight. Whatever was already written stays on disk. */
  | { op: 'backup.restore.cancel'; machineId: string }
  // ── conflicts (ADR-0005) ───────────────────────────────────────────────────
  | { op: 'conflict.list'; vaultId?: string }
  | { op: 'conflict.resolve'; vaultId: string; pairId: string; path: string; keep: 'local' | 'remote' }
  // ── settings ───────────────────────────────────────────────────────────────
  | { op: 'settings.get' }
  | { op: 'settings.set'; patch: DeviceSettingsPatch }
  // ── browsing & diagnostics ─────────────────────────────────────────────────
  /** List directories on the DAEMON's filesystem, so a remote GUI can pick server folders. */
  | { op: 'fs.list'; path: string }
  | { op: 'fs.roots' }
  | { op: 'activity.list'; vaultId?: string; limit?: number }
  | { op: 'bridge.restart' }
  /**
   * Voluntary, planned shutdown — the safe alternative to killing the daemon process from outside
   * it. Refuses new sync work immediately and lets any already-running job finish naturally (never
   * cancelled) up to `timeoutMs`, falling back to a cancel-based stop only if that deadline passes.
   * The daemon then exits on its own; a supervisor (the desktop app's `LocalDaemonSupervisor`, or
   * systemd) restarts it exactly as it would any other exit, which is what makes this the safe way
   * to pick up a freshly-built daemon during development, or (later) an auto-update.
   */
  | { op: 'daemon.shutdown'; timeoutMs?: number }
  /**
   * Measure THIS daemon's own throughput — the GUI's "Geek mode" speed test. Deliberately
   * self-measuring: a remote GUI asks each device to time itself, rather than timing the tailnet
   * hop, so the result is that machine's real ceiling (ADR-0011) and not the path to it.
   *
   * Costs real upload quota and writes a disposable probe to the vault root, so it only ever runs
   * on an explicit user action — never on a schedule.
   */
  | { op: 'diag.speedtest'; probeBytes?: number };

export type ControlOp = ControlRequest['op'];

/** Maps each request op to the shape of `ControlResponse.data` it resolves with. */
export interface ControlResultMap {
  'status': DaemonStatus;
  'login': { needsVerification: boolean };
  'login.verify': { ok: true };
  'logout': { ok: true };
  'vault.list': { vaults: Vault[] };
  'vault.create': { vault: Vault };
  'vault.update': { vault: Vault };
  'vault.delete': { ok: true };
  'vault.unlock': { state: VaultUiState };
  'vault.lock': { state: VaultUiState };
  'folder.add': { pair: FolderPair };
  'folder.update': { pair: FolderPair };
  'folder.remove': { ok: true };
  'sync.now': { jobIds: string[] };
  'sync.cancel': { cancelled: string[] };
  'sync.resync': { jobId: string };
  /** `jobId` when the choice started work now; `resumesAt` (epoch ms) when it scheduled it. */
  'sync.decide': { accepted: true; jobId?: string; resumesAt?: number };
  'sync.unstage': { ok: true };
  'direct.target.list': { targets: DirectTargetStatus[] };
  'direct.target.create': { target: DirectTarget };
  'direct.target.update': { target: DirectTarget };
  'direct.target.remove': { ok: true };
  'direct.folder.add': { pair: DirectFolderPairInfo };
  'direct.folder.update': { pair: DirectFolderPairInfo };
  'direct.folder.remove': { ok: true };
  'direct.sync.now': { jobIds: string[] };
  'direct.sync.cancel': { cancelled: string[] };
  'direct.sync.resync': { jobId: string };
  'backup.list': { machines: MachineBackupStatus[] };
  'backup.create': { machine: MachineBackupInfo };
  'backup.update': { machine: MachineBackupInfo };
  'backup.proof': { proof: RestoreProofSummary };
  'backup.remove': { ok: true };
  'backup.now': { runId: string };
  'network.status': { network: NetworkGateInfo };
  'network.decide': { network: NetworkGateInfo };
  'backup.cancel': { cancelled: boolean };
  'backup.restorePoints': { machineId: string; restorePoints: RestorePointInfo[] };
  /** `path`/`parent` are restic's own spelling; `displayPath` is the same location for a human. */
  'backup.browse': {
    machineId: string;
    snapshotId: string;
    path: string;
    displayPath: string;
    parent?: string;
    entries: SnapshotEntryInfo[];
    /** The listing hit its cap — there are more entries than these. */
    truncated?: boolean;
  };
  /**
   * `target` is the ABSOLUTE path the daemon resolved and is writing into, echoed back on purpose:
   * the caller supplied a string, and "where did my files actually go" must be answerable without
   * reading the daemon's log.
   */
  'backup.restore': { restoreId: string; dryRun: boolean; target: string };
  'backup.restore.cancel': { cancelled: boolean };
  'conflict.list': { conflicts: SyncConflict[] };
  'conflict.resolve': { ok: true };
  'settings.get': { device: unknown; global: unknown };
  /**
   * `restartRequired` names the patched fields that were **persisted but are not live yet** —
   * today the two binary paths handed to long-lived children at daemon start. Reported rather than
   * assumed: "saved" and "in effect" are different facts, and a client that cannot tell them apart
   * shows the same silent lie this op used to tell by dropping unknown fields. Absent or empty
   * means everything in the patch took effect immediately.
   */
  'settings.set': { ok: true; restartRequired?: string[] };
  'fs.list': { path: string; parent?: string; entries: FsEntry[] };
  'fs.roots': { roots: FsEntry[] };
  'activity.list': { entries: ActivityEntry[] };
  'bridge.restart': { bridge: BridgeInfo };
  'daemon.shutdown': { accepted: boolean };
  'diag.speedtest': { report: diag.SpeedTestReport };
}

/** Result type for a given op — lets clients write `ResultOf<'status'>` instead of casting. */
export type ResultOf<Op extends ControlOp> = Op extends keyof ControlResultMap
  ? ControlResultMap[Op]
  : never;

/** Stable, machine-readable error codes. The GUI branches on these, never on `message`. */
export type ControlErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'not_found'
  | 'conflict'
  | 'locked'
  | 'logged_out'
  | 'bridge_down'
  | 'rclone_failed'
  | 'needs_resync'
  | 'busy'
  | 'unsupported'
  | 'internal';

export interface ControlResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: { code: ControlErrorCode | string; message: string };
}

/** Events the daemon streams to clients (progress, bridge up/down, vault state changes). */
export type ControlEvent =
  | { type: 'sync.progress'; progress: SyncProgress }
  | { type: 'backup.progress'; progress: MachineBackupProgressInfo }
  | { type: 'backup.restore.progress'; progress: RestoreProgressInfo }
  | { type: 'bridge.status'; bridge: BridgeInfo }
  | { type: 'vault.state'; vaultId: string; state: VaultUiState }
  | { type: 'conflict.new'; conflict: SyncConflict }
  | { type: 'activity'; entry: ActivityEntry }
  | { type: 'status'; status: DaemonStatus };

// Transport (Unix domain socket / named pipe serving HTTP; ADR-0004)
export * from './socketPath.js';
export * from './server.js';
export * from './client.js';

/** Pure predicates the renderer calls at runtime — kept Node-free; see `guards.ts`. */
export * from './guards.js';
