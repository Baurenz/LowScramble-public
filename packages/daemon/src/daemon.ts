/**
 * The composition root: the one place where settings, secrets, vaults, the bridge, rclone, the
 * sync engine, the scheduler and the control API are wired into a running daemon.
 *
 * ## Start-up order, and why it is that order
 *
 * ```
 * config dir → SettingsStore → SecretStore → VaultManager → bridge → rclone → sync engine
 *            → scheduler → control server
 * ```
 *
 * Secrets before vaults, because a vault's *state* (`locked` / `unlocked` / `ciphertext-only`) is
 * a question about the keystore. The bridge before rclone, because every rclone remote is defined
 * relative to the bridge's URL. The control server **last**, so a client can never observe a
 * half-built daemon — but it is started even when the bridge is down or the account is logged out,
 * because "why is nothing syncing" is exactly the question the control API exists to answer.
 *
 * ## Degraded, not dead
 *
 * Almost nothing here is fatal. A missing Scramble session, an unreachable bridge, an rclone that
 * refuses to start: each becomes a `DaemonStatus.issues` entry and an activity line, and the
 * daemon keeps serving. The only genuinely fatal conditions are a keystore that cannot be opened
 * and a control socket that cannot be bound — without the first there are no keys to work with,
 * and without the second there is no way to tell anyone.
 *
 * ## Restarting rclone on unlock/lock
 *
 * rclone reads `RCLONE_CONFIG_*` once, at exec, so the set of remotes it knows is frozen at spawn.
 * Unlocking or locking a vault therefore restarts `rclone rcd` ({@link Daemon.applyRemotes}),
 * guarded by a fingerprint so an unrelated settings write does not churn the process. Sync jobs
 * are unaffected: they are one-shot CLI invocations carrying their own single-vault environment
 * (see {@link Daemon.resolveSyncTarget}), which is also why a locked vault's key is never present
 * in any long-lived process.
 */

import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createWriteStream, existsSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { hostname, homedir } from 'node:os';
import {
  SettingsStore,
  VaultManager,
  DirectTargetManager,
  MachineBackupManager,
  MIN_RESERVE_BYTES,
  SEED_TAG,
  machineTagFor,
  summariseProofs,
  createSecretStore,
  defaultBackend,
  defaultResticCacheDir,
  ensureConfigRoot,
  configRoot,
  pairStateDir,
  resolveKeystorePassphrase,
  vaultStateDir,
  rclone as coreRclone,
  restic as coreRestic,
  shadowCopy,
  resticRestore,
  systemLayout,
  rawBoot,
  sync as coreSync,
  directEvents as coreDirectEvents,
  transport as coreTransport,
  diag as coreDiag,
  network as coreNetwork,
} from '@lowscramble/core';
import {
  NetworkChoiceError,
  NetworkGateStore,
  applyGateChoice,
  capReached,
  decideNetworkGate,
  endAllowanceAfterCap,
  gateInfo,
  needsPersist,
  observeNetwork,
  type GateChoice,
  type GateDecision,
  type NetworkGateState,
} from './networkGate.js';
import type {
  ConfigPaths,
  DeviceSettings,
  DirectFolderPair,
  DirectTarget,
  FolderPair,
  MachineBackup,
  MachineBackupPhase,
  MachineBackupProgress,
  MachineBackupRun,
  MachineWindowSpend,
  SecretStore,
  Vault,
  VaultState,
} from '@lowscramble/core';
import {
  ControlServer,
  controlSocketPath,
  DEFAULT_TAILSCALE_PORT,
  tailscaleControlTarget,
  type ActivityEntry,
  type BridgeInfo,
  type ControlErrorCode,
  type ControlEvent,
  type ControlSocketTarget,
  type DaemonHealth,
  type DaemonStatus,
  type DeviceSettingsPatch,
  type DirectFolderAddInput,
  type DirectFolderPairStatus,
  type DirectFolderPairInfo,
  type DirectFolderPatch,
  type DirectTargetCreateInput,
  type DirectTargetPatch,
  type DirectTargetStatus,
  type FolderAddInput,
  type FolderPairStatus,
  type FolderPatch,
  type FsEntry,
  type MachineBackupCreateInput,
  type MachineBackupHold,
  type NetworkGateInfo,
  type MachineBackupInfo,
  type MachineBackupPatch,
  type MachineBackupProgressInfo,
  type MachineBackupStatus,
  type PairHold,
  type ControlResultMap,
  type RestorePointInfo,
  type RestoreProofReport,
  type RestoreProofSummary,
  type RestoreProgressInfo,
  type RestoreRunInfo,
  type QuotaChoice,
  type SyncConflict,
  type SyncPlanInfo,
  type UploadQuotaStatus,
  type VaultCreateInput,
  type VaultPatch,
  type VaultStatus,
  type VaultUiState,
} from '@lowscramble/ipc';
import { ActivityLog } from './activity.js';
import { BridgeLogForwarder } from './bridgeLog.js';
import type { DaemonConfig } from './config.js';
import { ControlError, controlCodeForResticFailure } from './errors.js';
import { Coalescer, ProgressThrottle } from './events.js';
import { listDirectory, listRoots, type FsListResult } from './fsBrowse.js';
import { freeLoopbackPort } from './freePort.js';
import { createControlHandler } from './handler.js';
import { assertScannableHost, forgetHostKeys, pinHostKeys } from './knownHosts.js';
import type { Logger } from './logging.js';
import { bridgeRetryBlocked, CrashLoopRetry, CRASH_LOOP_RETRY_INTERVAL_MS } from './crashLoopRetry.js';
import {
  BROWSE_TIMEOUT_MS,
  MACHINE_STOP_WAIT_MS,
  type ResticCapture,
  MACHINE_TICK_MS,
  MAX_SUSPEND_MS,
  QUOTA_POLL_MS,
  QUOTA_UNREADABLE_STOPPED_TEXT,
  RESTIC_PASSWORD_FILE,
  RESUME_AFTER_STOP_MS,
  USER_STOP_COOLDOWN_MS,
  accountRemainingBytes,
  captureRestic,
  chargeWindowSpend,
  checkShadowCopy,
  currentWindowSpend,
  decideBrakeTick,
  decideQuotaBrake,
  decideResume,
  killResticTreeSync,
  machineHold,
  declaredMountsMissing,
  missingMountsMessage,
  mountLooksMounted,
  nextMachineRunAt,
  restorePointReading,
  stopAndSettle,
  observedWindowSpend,
  passwordFileProblem,
  quotaResumeAt,
  resolveResticBinary,
  resticPasswordFile,
  runMessageFor,
  failedRunLogTail,
  seedProgressFor,
  stopCauseFor,
  suspendPlan,
  unreadableTickLimit,
  windowAfterCharge,
  windowSpentBytes,
  windowsRunsElevated,
  type BrakeCause,
  type BrakeWindow,
  type MachineRunState,
  type QuotaBrake,
} from './machineBackups.js';
import { HeartbeatReporter, loadHeartbeatConfig } from './heartbeat.js';
import {
  mapBridge,
  mapConflict,
  mapMachineProgress,
  mapPlan,
  mapProgress,
  mapRestorePoint,
  mapVaultState,
} from './mapping.js';
import type { DaemonPorts } from './ports.js';
import { stripSecrets } from './sanitise.js';
import { resolveScrambleCliLauncher } from './scrambleCli.js';
import { ScrambleSession, accountFigureIsFresh } from './session.js';
import { DAEMON_BUILD, DAEMON_VERSION } from './version.js';

/** How long a built `DaemonStatus` may be reused before it is rebuilt. */
const STATUS_CACHE_MS = 1_000;
/** Minimum gap between two broadcast `status` events. */
const STATUS_EVENT_MS = 1_000;
/** Unconditional `status` broadcast interval, so a GUI that missed an event still converges. */
const STATUS_HEARTBEAT_MS = 30_000;
/** Bridge health wait during startup / after a restart. */
const BRIDGE_READY_MS = 20_000;
/** Minimum gap between two speed tests — each one spends real upload quota (ADR-0011). */
const SPEEDTEST_COOLDOWN_MS = 60_000;
/**
 * Smallest slice worth starting for a staged folder. Below it the pair waits for the window instead.
 *
 * Two reasons, and the second is the one that bites. A run of a few hundred megabytes still pays for
 * a full two-sided listing over the vendor bridge's single core (ADR-0011), so the overhead starts
 * to dominate what it actually moves. And the degenerate end of that — a budget at or below zero —
 * makes `buildBackupArgs` throw, which settles as a `precondition` failure, which takes the ordinary
 * backoff path: a folder behaving *exactly* as instructed would park itself after eight days.
 */
const MIN_STAGED_RUN_BYTES = 1_000_000_000;
/**
 * How long a direct pair's local-folder `stat()` may take before `status()` gives up on it.
 *
 * Deliberately short: it is only used for the cosmetic "changed 3 h ago" line, and the cost of
 * waiting is borne by every status poll on the machine. See {@link Daemon.#directPairStatus}.
 */
const LOCAL_STAT_TIMEOUT_MS = 2_000;
/** How often event-triggered sync re-reads its (in-memory) pair config as a catch-all. */
const EVENT_SYNC_REFRESH_MS = 30_000;

export interface DaemonStartOptions {
  config: DaemonConfig;
  logger: Logger;
  /** Bearer token for the ADR-0007 TCP listener. Never read from argv (see `config.ts`). */
  token?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Called once, after a `daemon.shutdown` control request has finished draining and tearing
   * everything down, so the process wrapper (`index.ts`) can exit through its own existing
   * shutdown-timeout/kill-tree safety net rather than `Daemon` reaching for `process.exit` itself.
   */
  onRequestExit?: () => void;
}

/** A machine backup in flight, and everything needed to stop it and settle it. */
interface ActiveMachineRun {
  runId: string;
  startedAt: string;
  run: coreRestic.ResticBackupRun;
  brake: QuotaBrake;
  /**
   * The child's complete environment — reused verbatim for the retention and unlock commands that
   * follow the run. **Carries the obscured bridge password: never log it, never put it in a
   * message.**
   */
  env: Record<string, string>;
  /** What the run read, and whether through a VSS shadow copy: `checkShadowCopy` asks about both. */
  sourcePaths: readonly string[];
  useFsSnapshot: boolean;
  /** Resolves once the run is over AND recorded. A shutdown waits for this, not for restic alone. */
  settled?: Promise<void>;
  /** The quota-brake poll. Cleared the moment the run settles. */
  poll: NodeJS.Timeout;
  /**
   * Set when the poll stopped this run because the connection turned metered (`metered`) or the
   * person's byte cap for it was spent (`cap`). The stop itself travels as the `paused` reason —
   * no new persisted stop reason — and this flag is what lets the settle path tell the two apart.
   */
  meteredStop?: 'metered' | 'cap';
  /**
   * The account's `usedBytes` when this run began counting against a metered-connection cap — the
   * baseline for "how much has it uploaded since". Account-wide (another device's upload counts
   * too), which errs towards stopping, the right way to be wrong over a data plan. `reservedBytes`
   * is deliberately not part of it: a vault sync's reservation is not this run's upload.
   */
  meteredStartUsedBytes?: number;
  /** Declared mounts absent at the start and left out of this run (`MachineBackupRun.skippedMounts`). */
  skippedMounts?: string[];
  /**
   * Set by the poll when it decides to stop, so the settle path can say which brake it was.
   *
   * `quota-unreadable` is a third kind and reads differently on the card: the other two mean the
   * allowance ran out, this one means nobody could see it any more.
   */
  brakeCause?: BrakeCause;
  /**
   * Set while restic is FROZEN at the brake instead of stopped (ADR-0019, 2026-11-15).
   *
   * A suspended run still owns its entry in `#machineRuns` — it is the same restic, with its place
   * in the walk intact — but it uploads nothing, so for every question of the form "is a backup
   * using the bridge" it counts as absent ({@link Daemon.#machineBackupActive}). `until` is when the
   * poll next asks whether it may be woken; before that it costs no `scramble-cli info` at all.
   */
  suspended?: { since: number; until: number; cause: BrakeCause };
  /**
   * The last progress frame before a suspension. The live map is cleared then (a client must be
   * told the run is not moving), and this is what still knows how far the walk got — for the seed
   * reading while it sleeps, and for the run record if it is stopped without ever being woken.
   */
  suspendedFrame?: MachineBackupProgressInfo;
  /**
   * True once this run has been suspended: what it spent up to then is already on the window
   * counter, so its final settling may only charge what came after — never restic's whole-run
   * total a second time.
   */
  chargedInParts?: boolean;
  /** Polls in a row that produced no new account figure. Bounded — see `decideBrakeTick`. */
  unreadableTicks: number;
  /**
   * The quota window this run is currently spending from, and where it stood when it began to.
   *
   * Seeded from the server's own figure at the start gate, which is the only moment it is *known* to
   * be fresh — the gate refuses to start otherwise — and re-based by the poll when the allowance
   * resets under a run in flight (`decideBrakeTick`). What the run spends is charged to the window
   * it is in when it settles: a run that carried on past a reset is the new day's run, and what it
   * spent before the reset belongs to a window that no longer exists.
   */
  window: BrakeWindow;
  /** True once {@link window} has been re-based, i.e. this run has lived through a reset. */
  rolled?: boolean;
  /**
   * Account-wide remaining at the last reading a poll accepted (the start gate's, before the first).
   *
   * What bounds how long the run may go blind: see `unreadableTickLimit`.
   */
  lastRemainingBytes: number;
  /** `AccountInfo.observedAt` of the last figure a poll accepted, so the next can tell it moved. */
  lastObservedAt?: number;
  /**
   * The lowest account-wide remaining a poll saw, i.e. how far this run got through its budget.
   *
   * The only mid-run measure of spending there is: restic reports `data_added_packed` in the FINAL
   * summary only, and a run that is stopped never prints one. It over-counts, because a vault sync
   * uploading beside the backup moves the same figure — which is the conservative direction, and
   * exactly the yardstick the in-run brake is already built on.
   */
  lowestRemainingBytes?: number;
}

export class Daemon implements DaemonPorts {
  readonly #config: DaemonConfig;
  readonly #log: Logger;
  readonly #env: NodeJS.ProcessEnv;
  readonly #token: string | undefined;
  readonly #paths: ConfigPaths;
  readonly #settings: SettingsStore;
  readonly #secrets: SecretStore;
  readonly #vaults: VaultManager;
  /**
   * SSH-reachable machines this device syncs straight to — no Scramble Cloud, no bridge, no
   * crypt layer. See `packages/core/src/direct/types.ts` for why this is deliberately NOT a
   * `Vault`.
   */
  readonly #directTargets: DirectTargetManager;
  /**
   * Whole machines this daemon captures into a restic repository — the vault's
   * `features/Machine-Restore-Points.md`.
   */
  readonly #machines: MachineBackupManager;
  /**
   * The restic side of a machine backup: one child process at a time, braked by the account's own
   * daily-allowance figure.
   *
   * Deliberately NOT one of the two `SyncEngine`s. restic owns its own encryption, dedup index and
   * retention; it has no remote of ours, no bisync baseline, no conflicts and no `--max-transfer`
   * budget — and it must never be auto-restarted, because a restart after the quota brake fired
   * would spend the very allowance the brake was protecting.
   *
   * Not `readonly`: the runner captures its binary path at construction, so a `settings.set` of
   * `resticPath` replaces it (`#refreshResticBinary`) rather than waiting for a daemon restart.
   */
  #restic: coreRestic.ResticRunner;
  /** Machine id → the run in flight. At most one entry: see {@link Daemon.#startMachineRun}. */
  readonly #machineRuns = new Map<string, ActiveMachineRun>();
  /** Machine id → what the daemon remembers between runs. In-memory; rebuilt from `lastRun`. */
  readonly #machineState = new Map<string, MachineRunState>();
  /**
   * Last refusal logged per machine, so a refusal that repeats every tick (once a minute) is logged when
   * its reason changes and at most hourly otherwise — not 1,440 identical lines a day.
   */
  readonly #refusalLogged = new Map<string, { reason: string; at: number }>();
  /** Machine id → the newest progress frame, so a client that reconnects mid-run still sees it. */
  readonly #machineProgress = new Map<string, MachineBackupProgressInfo>();
  /** At most one restore per machine — see `restoreFromBackup`. */
  readonly #restoreRuns = new Map<string, resticRestore.ResticRestoreRun>();
  /**
   * Restores that have passed their start checks but are not in `#restoreRuns` yet — the same claim
   * `#machineStarting` is for backups, and needed for the same reason: the entry only appears a few
   * awaits later, and in that gap a suspended backup could be woken (or a new one started) on top of
   * a restore that is already committed to running. Read through {@link Daemon.#restoreActive}.
   */
  #restoreStarting = 0;
  readonly #restoreProgress = new Map<string, RestoreProgressInfo>();
  /**
   * How each machine's most recent restore ended.
   *
   * In memory only, deliberately: a restore is an interactive act with a human watching it, and
   * persisting one would imply a restore history this feature does not keep. Losing it on a daemon
   * restart is honest — the files it wrote are still on disk either way.
   */
  readonly #lastRestore = new Map<string, RestoreRunInfo>();
  /**
   * Machine id → the newest source-byte total a scan reported.
   *
   * The denominator of the seed reading, and the reason it is only an estimate: it is the size of
   * what restic *walked*, while what it uploads is deduplicated and compressed. Kept here rather
   * than persisted because a fresh scan supersedes it within minutes of any run starting.
   */
  readonly #machineScanTotals = new Map<string, number>();
  /**
   * Machine id → the last restore-point listing, and when it was taken.
   *
   * Populated only by an explicit `backup.restorePoints`, never by a status poll: listing a
   * repository costs a round trip over the single-core bridge (ADR-0011), and `status()` is polled
   * by every connected client.
   */
  readonly #machineSnapshots = new Map<string, { at: number; points: RestorePointInfo[] }>();
  #machineTimer: NodeJS.Timeout | undefined;
  #heartbeat: HeartbeatReporter | undefined;
  /**
   * Machine id of a run between "allowed to start" and "spawned".
   *
   * Set and read synchronously, because `#machineRuns` is only populated several `await`s later —
   * long enough for a scheduler tick and a `backup.now` to both pass the one-at-a-time gate and
   * spawn two restic processes, which would brake against the same account figure without seeing
   * each other's spending.
   */
  #machineStarting: string | undefined;
  readonly #bridge: coreTransport.BridgeSupervisor;
  /** Optional download-only bridge farm — see `#baseRemoteInput` for how its proxy, when present,
   * takes over from `#bridge` as the URL every rclone remote points at. Gated behind
   * `SCRAMBLESYNC_DOWNLOAD_FARM_SIZE`; unset means both stay `undefined` and nothing about today's
   * single-bridge behaviour changes. */
  readonly #farm: coreTransport.FarmSupervisor | undefined;
  readonly #farmProxy: coreTransport.BridgeFarmProxy | undefined;
  readonly #rclone: coreRclone.RcloneDaemon;
  readonly #conflicts: coreSync.ConflictStore;
  readonly #engine: coreSync.SyncEngine;
  /**
   * A SECOND, separate engine for direct-target jobs — deliberately not sharing `#engine`.
   *
   * `SyncEngineOptions.quota`'s `QuotaGate.headroom(bytes)` takes no pair/vault id, so it cannot be
   * selectively bypassed per-job on one shared engine — a job here would either wrongly consume the
   * Scramble account's 70 GB/day allowance or need that gate threaded with an exemption everywhere
   * it is read. A second instance with `quota` and `bandwidthKiBps` both omitted is the only way to
   * guarantee a 126 GB NAS backup is never throttled against a cap that does not apply to it, while
   * still reusing the engine's queue/cancel/progress machinery (confirmed generic — remote-name and
   * local-path only, no Scramble assumption anywhere in it). Shares `#conflicts` harmlessly: direct
   * pairs are always one-way backup, so they never produce a conflict to store.
   */
  readonly #directEngine: coreSync.SyncEngine;
  readonly #scheduler: coreSync.Scheduler;
  /**
   * A second, independent `Scheduler` for direct-target pairs — `Scheduler` is bound to exactly one
   * `engine` field, so covering `#directEngine` means a second instance, not a shared one. Confirmed
   * generic over any `FolderPair`-shaped input (only ever reads `id`/`enabled`/`uploadPriority`), so
   * `toFolderPair()` (below) is the whole adapter needed. No `quotaResumeAt`/`stagedBudgetFor` —
   * direct jobs never see `quota-exceeded` or a staged budget, so the defaults (uncapped, +1h) are
   * simply never exercised. Interval comes from `GlobalSettings.defaults.syncIntervalSeconds`, the
   * same fallback a vault with no `schedule.intervalSeconds` of its own already uses — a direct
   * target has no interval field of its own today, so there is nothing more specific to read.
   */
  readonly #directScheduler: coreSync.Scheduler;
  /**
   * Event-triggered sync for direct pairs that carry an `events` block (local watcher, hint
   * session, after-change hook) — see core's `direct/events/` and the vault note
   * `features/Event-Triggered-Sync.md`. Runs exactly when `#directScheduler` does (auto-sync on);
   * a pair without an `events` block never reaches it.
   */
  readonly #eventSync: coreDirectEvents.DirectEventSync;
  /** Pairs whose current job was started by `#eventSync` (so its start is already logged). */
  readonly #eventLaunched = new Set<string>();
  /**
   * Set only for the synchronous span of `#directEngine.run()` in `#launchDirectForEvent`: the
   * engine emits `job.queued` inside that call when — and only when — it creates a NEW job, so the
   * queued handler can tell "our launch made this job" from "run() joined an existing one".
   */
  readonly #eventLaunchPending = new Map<string, coreDirectEvents.EventSyncReason[]>();
  /** Pairs whose "cannot run automatically" note was already logged — cleared on a good run. */
  readonly #eventBlockedNoted = new Set<string>();
  #eventRefreshTimer: NodeJS.Timeout | undefined;
  /**
   * The one slow retry a crash-looping bridge gets — armed by the bridge's `crash-loop` condition,
   * disarmed by every other one and by shutdown, firing {@link Daemon.#retryBridgeAfterCrashLoop}.
   * See `crashLoopRetry.ts` for why this cannot become a tight loop.
   */
  readonly #bridgeCrashLoopRetry: CrashLoopRetry;
  /** rclone's counterpart — fires {@link Daemon.#retryRcloneAfterCrashLoop}. */
  readonly #rcloneCrashLoopRetry: CrashLoopRetry;
  /**
   * Rolling-24 h record of what this device has uploaded, so the daily cap can be *planned* against
   * rather than discovered partway through a large folder. Device-local; never synced.
   */
  readonly #uploads: coreSync.UploadLedger;
  readonly #holds: coreSync.QuotaHoldStore;
  /**
   * The metered-connection gate (ADR-0020): the person's standing answer, device-local and never
   * synced. Machine backups only — a vault sync is paced by its own scheduler and plan.
   */
  readonly #netGate: NetworkGateStore;
  readonly #netProbe: coreNetwork.NetworkCostProbe;
  /** The validated `%SystemRoot%` PowerShell is started from; `undefined` = the default. */
  readonly #systemRoot: string | undefined;
  /** Last reading, kept {@link NETWORK_COST_TTL_MS} so the minute tick never starts PowerShell. */
  #netCost: coreNetwork.NetworkCost | undefined;
  #netCostAt = 0;
  #netInFlight: Promise<coreNetwork.NetworkCost> | undefined;
  readonly #session: ScrambleSession;
  readonly #activity = new ActivityLog();
  readonly #progress: ProgressThrottle;
  readonly #statusEvents: Coalescer;
  readonly #startedAt = Date.now();

  #server: ControlServer | undefined;
  #statusCache: { at: number; status: DaemonStatus } | undefined;
  #statusHeartbeat: NodeJS.Timeout | undefined;
  #remoteFingerprint: string | undefined;
  #rcloneVersion: string | undefined;
  #applyingRemotes: Promise<void> = Promise.resolve();
  #stopping: Promise<void> | undefined;
  #ready = false;
  readonly #onRequestExit: (() => void) | undefined;
  /** Set the instant `requestGracefulShutdown` is accepted — before the drain even starts — so a
   * second concurrent call is rejected immediately rather than racing the first. */
  #shutdownRequested = false;
  /** Aborted when the machine runs are stopped for a shutdown, whichever way it was asked for. */
  readonly #shutdownAbort = new AbortController();
  /** When the last speed test started — the server-side half of "explicit user action only". */
  #speedTestAt: number | undefined;

  private constructor(parts: {
    config: DaemonConfig;
    logger: Logger;
    env: NodeJS.ProcessEnv;
    token: string | undefined;
    paths: ConfigPaths;
    settings: SettingsStore;
    secrets: SecretStore;
    vaults: VaultManager;
    directTargets: DirectTargetManager;
    machines: MachineBackupManager;
    bridge: coreTransport.BridgeSupervisor;
    farm?: coreTransport.FarmSupervisor;
    farmProxy?: coreTransport.BridgeFarmProxy;
    rclone: coreRclone.RcloneDaemon;
    conflicts: coreSync.ConflictStore;
    session: ScrambleSession;
    onRequestExit?: () => void;
  }) {
    this.#config = parts.config;
    this.#log = parts.logger;
    this.#env = parts.env;
    this.#token = parts.token;
    this.#paths = parts.paths;
    this.#settings = parts.settings;
    this.#secrets = parts.secrets;
    this.#vaults = parts.vaults;
    this.#directTargets = parts.directTargets;
    this.#machines = parts.machines;
    this.#bridge = parts.bridge;
    this.#farm = parts.farm;
    this.#farmProxy = parts.farmProxy;
    this.#rclone = parts.rclone;
    this.#conflicts = parts.conflicts;
    this.#session = parts.session;
    this.#onRequestExit = parts.onRequestExit;

    this.#uploads = new coreSync.UploadLedger({
      path: coreSync.uploadLedgerPath(parts.paths.root),
      onRepair: (message) => this.#log.warn(message),
      // The account's own figure feeds the PLANNER, not just the display. The buckets only advance
      // when a job finishes, so a daemon killed mid-transfer loses everything that run had already
      // sent — measured 2026-07-27: account 14 GB, ledger 1.99 GB, i.e. the next run would have been
      // sized against 12 GB of allowance that was already gone. Read live rather than cached, so a
      // refresh between two launch decisions is picked up by the second one.
      accountUsedBytes: () => this.#session.account()?.upload?.usedBytes,
    });
    this.#holds = new coreSync.QuotaHoldStore({
      path: coreSync.quotaHoldsPath(parts.paths.root),
      onRepair: (message) => this.#log.warn(message),
    });
    this.#netGate = new NetworkGateStore(parts.paths.root);
    // `SystemRoot` is an environment variable, and a per-user one can shadow it: it decides which
    // `powershell.exe` this elevated daemon runs. Only the real thing is accepted — `<drive>:\Windows`.
    const envRoot = process.env['SystemRoot'];
    const systemRoot = envRoot !== undefined && /^[A-Za-z]:\\Windows$/i.test(envRoot) ? envRoot : undefined;
    this.#systemRoot = systemRoot;
    this.#netProbe = coreNetwork.createNetworkCostProbe({
      platform: process.platform,
      run: runFixedCommand,
      ...(systemRoot !== undefined ? { systemRoot } : {}),
      overrides: () => ({ unmeteredNetworks: this.#netGate.state.trustedNetworks ?? [] }),
    });
    this.#engine = new coreSync.SyncEngine({
      configRoot: parts.paths.root,
      resolveTarget: (vaultId) => this.resolveSyncTarget(vaultId),
      conflicts: parts.conflicts,
      ...(parts.settings.device().rclonePath !== undefined &&
      parts.settings.device().rclonePath !== ''
        ? { rclonePath: parts.settings.device().rclonePath as string }
        : {}),
      bandwidthKiBps: () => this.#settings.device().bandwidthKiBps,
      // The 80 % ceiling, enforced at the spawn point so the scheduler, `syncNow`, the CLI and a
      // remote GUI are all subject to it — a check in any one caller is a check three callers skip.
      // Read per call so changing the setting takes effect without restarting the daemon.
      quota: {
        headroom: (bytes) => this.#uploads.headroom(bytes, this.#ceilingFraction()),
        // Bracketed reserve/release, so two concurrent jobs cannot each be told the whole budget
        // is free. Release is unconditional in `#settle` — a failed job that kept its reservation
        // would shrink the budget permanently until the daemon restarted.
        reserve: (pairId, bytes) => {
          this.#uploads.reserve(pairId, bytes);
        },
        release: (pairId) => {
          this.#uploads.release(pairId);
        },
        // A run cleared the gate, so a stored refusal/pause for it is stale. A staged slice keeps its
        // hold: that one is the user's own arrangement, rewritten when the slice finishes.
        passed: (pairId, staged) => {
          if (staged || this.#holds.get(pairId) === undefined) return;
          void this.#holds
            .clearHold(pairId)
            .then(() => this.#statusDirty())
            .catch((err: unknown) =>
              this.#log.warn('could not clear a stale quota hold', { error: describe(err) }),
            );
        },
      },
    });
    this.#restic = new coreRestic.ResticRunner({
      binary: resolveResticBinary(parts.settings.device(), parts.env),
    });
    // No `quota`, no `bandwidthKiBps` — see the field doc on `#directEngine`.
    this.#directEngine = new coreSync.SyncEngine({
      configRoot: parts.paths.root,
      resolveTarget: (targetId) => this.resolveDirectTarget(targetId),
      conflicts: parts.conflicts,
      ...(parts.settings.device().rclonePath !== undefined &&
      parts.settings.device().rclonePath !== ''
        ? { rclonePath: parts.settings.device().rclonePath as string }
        : {}),
    });
    this.#scheduler = new coreSync.Scheduler({
      engine: this.#engine,
      plan: () => this.#plan(),
      // A quota wall is a clock, not a fault: the ledger knows the moment the rolling window
      // actually reopens, so a paused pair resumes by itself instead of being parked by backoff
      // hours before the quota moves. See Scheduler's "clock, not a fault" note.
      quotaResumeAt: (now) => this.#uploads.nextResetAt(now),
      // The one place a scheduled run can be capped. Answers `capped` only for a pair the user put
      // into the staged set via `sync.decide`, so automation can never invent a partial upload.
      stagedBudgetFor: (pair) => this.#stagedLaunchFor(pair),
      // A Scramble outage is a clock too: launch nothing while the bridge says Scramble itself is
      // down, and never count a run that fails anyway towards parking the pair.
      upstreamDown: () => this.#bridge.condition === 'upstream-down',
      // And so is a missing Scramble session: while the bridge reports `logged-out` the bridge is
      // down by design, so launch nothing and count nothing. Deliberately `logged-out` ONLY —
      // `auth-failed` is a real fault and keeps the ordinary failure path.
      signedOut: () => this.#bridge.condition === 'logged-out',
      onError: (err) => this.#log.warn('scheduled sync failed to start', { error: describe(err) }),
    });
    this.#directScheduler = new coreSync.Scheduler({
      engine: this.#directEngine,
      plan: () => this.#directPlan(),
      onError: (err) =>
        this.#log.warn('scheduled direct sync failed to start', { error: describe(err) }),
    });
    this.#eventSync = new coreDirectEvents.DirectEventSync({
      ports: {
        pairs: () => this.#eventPairSpecs(),
        target: (id) => this.#directTargets.get(id),
        isBusy: (pairId) => this.#directEngine.isBusy(pairId),
        launch: (targetId, pairId, reasons) => this.#launchDirectForEvent(targetId, pairId, reasons),
        activity: (level, targetId, pairId, message) => {
          this.#activity.add({ level, vaultId: targetId, pairId, message });
          // The activity list lives in memory; after a restart only the log can say whether the
          // hint subscription was up. What the user's own hook printed stays out of the file.
          this.#log[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info']('event sync', {
            targetId,
            pairId,
            message: message.replace(/^(After-change hook (?:ran|failed \([^)]*\))): [\s\S]*$/, '$1'),
          });
        },
        edgesChanged: (targetId, pairId, live) => this.#onEventEdgesChanged(targetId, pairId, live),
      },
      // A fixed system location or nothing — never a PATH lookup (see `resolveSshBinary`).
      sshBinary: coreDirectEvents.resolveSshBinary(parts.env) ?? null,
    });
    this.#bridgeCrashLoopRetry = new CrashLoopRetry({
      intervalMs: CRASH_LOOP_RETRY_INTERVAL_MS,
      onFire: (attempt) => {
        void this.#retryBridgeAfterCrashLoop(attempt);
      },
    });
    this.#rcloneCrashLoopRetry = new CrashLoopRetry({
      intervalMs: CRASH_LOOP_RETRY_INTERVAL_MS,
      onFire: (attempt) => {
        void this.#retryRcloneAfterCrashLoop(attempt);
      },
    });
    this.#progress = new ProgressThrottle({
      emit: (progress) => this.#emit({ type: 'sync.progress', progress }),
      intervalMs: 250,
    });
    this.#statusEvents = new Coalescer({
      intervalMs: STATUS_EVENT_MS,
      run: async () => {
        const status = await this.status(true);
        this.#emit({ type: 'status', status });
      },
      onError: (err) => this.#log.debug('status broadcast failed', { error: describe(err) }),
    });
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  static async start(options: DaemonStartOptions): Promise<Daemon> {
    const env = options.env ?? process.env;
    const log = options.logger;
    const root = options.config.configDir ?? configRoot(env);
    const paths = await ensureConfigRoot(root);

    const settings = await SettingsStore.open({
      root,
      logger: ({ level, message }) => {
        if (level === 'warn') log.warn(`settings: ${message}`);
        else log.info(`settings: ${message}`);
      },
    });

    const secrets = await openSecretStore(paths, options.config, log);
    // A `VaultManager` built before the keystore is readable would cache every vault as
    // `ciphertext-only`; opening it here (after `unlock`) primes the real states.
    const ref: { daemon: Daemon | undefined } = { daemon: undefined };
    const vaults = await VaultManager.open({
      settings,
      secrets,
      configDir: paths.root,
      destroyRemote: async (vault) => {
        const daemon = ref.daemon;
        if (daemon === undefined) throw new Error('daemon is not running');
        await daemon.destroyVaultRemote(vault);
      },
    });
    const directTargets = new DirectTargetManager({ settings, configDir: paths.root });
    const machines = new MachineBackupManager({ settings });

    const bridgePassword = await ensureBridgePassword(secrets, log);
    log.addSecret(bridgePassword);
    // The bridge's stderr is logged at warn (bridgeLog.ts); a line echoing its Basic auth header
    // carries the password base64-encoded, which the literal scrub above would not match.
    log.addSecret(Buffer.from(`${coreTransport.DEFAULT_BRIDGE_USER}:${bridgePassword}`).toString('base64'));

    const device = settings.device();

    // Optional bridge isolation (ADR-0011): when `$SCRAMBLESYNC_SCRAMBLE_HOME` is set — the desktop
    // supervisor sets it for every GUI-owned daemon — this daemon runs its Scramble bridge + session
    // against a DEDICATED `<home>/.scramble-cli` state dir with its own login, and on an OS-picked
    // free port instead of the default 1900. That lets it coexist with a user's manual
    // `scramble-cli webdav` mount (which owns 1900 and the real `~/.scramble-cli`) without two
    // bridges ever sharing one state dir. The headless/systemd daemon leaves the env unset and keeps
    // the original shared-home, port-1900 behaviour unchanged.
    const scrambleHome = env['SCRAMBLESYNC_SCRAMBLE_HOME']?.trim();
    const isolated = scrambleHome !== undefined && scrambleHome !== '';
    if (isolated) {
      await mkdir(scrambleHome, { recursive: true, ...(process.platform === 'win32' ? {} : { mode: 0o700 }) });
    }

    const bridgePort =
      parsePort(env['SCRAMBLESYNC_BRIDGE_PORT']) ??
      (isolated ? await freeLoopbackPort() : coreTransport.DEFAULT_BRIDGE_PORT);
    // Resolve how to actually launch scramble-cli on this platform. On POSIX this is just the bare
    // name; on Windows the npm global is a `.cmd` shim that `spawn` cannot run, so the launcher runs
    // its bundled `.js` entry via the current Node/Electron binary instead. Both the bridge and the
    // session must use the same launcher. See scrambleCli.ts.
    const stockCliLauncher = resolveScrambleCliLauncher(device.scrambleCliPath);
    // Optional performance patch (PERFORMANCE.md): a self-verifying, fail-closed rewrite of the same
    // installed bundle's obfuscation decoder + base64 marshalling + upload cipher-input, applied to a
    // sibling `.fast.js` file — never the installed file itself, never committed. Any failure along
    // the way (bundle not found, anchors don't match this build, patched output doesn't parse) falls
    // straight back to `stockCliLauncher` unchanged; the bridge must never be handed something broken.
    const bundlePatch = await coreTransport.resolvePatchedLauncher(stockCliLauncher, { logger: log });
    if (bundlePatch.applied.length > 0) {
      log.info('scramble-cli bundle patched for throughput', { applied: bundlePatch.applied });
    } else if (bundlePatch.notes.length > 0) {
      log.debug('scramble-cli bundle running unpatched', { notes: bundlePatch.notes });
    }
    const cliLauncher = bundlePatch.launcher;
    const bridge = new coreTransport.BridgeSupervisor({
      secrets,
      port: bridgePort,
      binary: cliLauncher.binary,
      prefixArgs: cliLauncher.prefixArgs,
      ...(isolated ? { stateHome: scrambleHome } : {}),
      // ADR-0011: everything the bridge does runs on one saturated core, so a health probe issued
      // mid-transfer queues behind the transfers and times out. Without this the supervisor read
      // that as "unreachable" and would restart a working bridge — observed live on 2026-07-27 at
      // 8.6 MiB/s. `ref.daemon` is undefined only during boot, when nothing is transferring yet.
      isTransferring: (): boolean => {
        const d = ref.daemon;
        return d !== undefined && d.#loadsTheBridge();
      },
      // The bridge answers an empty HTTP 500 both when it is wedged and when Scramble's own API is
      // down, and only the first is cured by a restart. On a 5xx probe the supervisor asks Scramble
      // directly; a 5xx there is `upstream-down` (no restart, no folder parked), anything
      // inconclusive keeps the old behaviour. Observed 2026-10-21, ~4.5 h of 503s.
      upstreamProbe: coreTransport.createUpstreamProbe(),
    });

    // Optional download-only bridge farm (PERFORMANCE.md Tier 2): manual opt-in via
    // SCRAMBLESYNC_DOWNLOAD_FARM_SIZE for now — download-only because it's the half of the farm
    // design proven safe with a COPIED session (no fresh-login provisioning UX to build yet); see
    // FarmSupervisor's own module doc for why uploads are deliberately out of scope here. Uses the
    // same (possibly bundle-patched) launcher as the primary bridge — downloads benefit from the
    // decoder/base64 patches same as the primary does.
    const farmSize = parseFarmSize(env['SCRAMBLESYNC_DOWNLOAD_FARM_SIZE']);
    let farm: coreTransport.FarmSupervisor | undefined;
    let farmProxy: coreTransport.BridgeFarmProxy | undefined;
    if (farmSize !== undefined) {
      const primarySessionHome = isolated ? scrambleHome : homedir();
      const theFarm: coreTransport.FarmSupervisor = new coreTransport.FarmSupervisor({
        secrets,
        size: farmSize,
        primarySessionHome,
        farmRoot: join(paths.root, 'farm'),
        binary: cliLauncher.binary,
        prefixArgs: cliLauncher.prefixArgs,
        logger: log,
        // Same signal the primary bridge gets, and it matters more here: N slots pulling at once
        // is exactly the load that makes a health probe time out on a bridge that is fine.
        isTransferring: (): boolean => {
          const d = ref.daemon;
          return d !== undefined && d.#loadsTheBridge();
        },
        // Without it every slot restart-loops through a Scramble outage on the empty 500 it relays.
        upstreamProbe: coreTransport.createUpstreamProbe(),
      });
      farm = theFarm;
      farmProxy = new coreTransport.BridgeFarmProxy({
        backends: () => theFarm.backends(),
        // Every write, and any read the farm can't currently serve, goes to the ONE bridge every
        // rclone remote pointed at before the farm existed — never a farm slot (BridgeFarmProxy's
        // own module doc: this is the actual enforcement point for "download-only", not a comment).
        primaryUrl: () => bridge.url,
        logger: log,
      });
      log.info('download farm enabled', { size: farmSize, primarySessionHome });
    }

    const rcloneDaemon = new coreRclone.RcloneDaemon({
      ...(device.rclonePath !== undefined && device.rclonePath !== ''
        ? { binary: device.rclonePath }
        : {}),
    });

    const conflicts = await coreSync.ConflictStore.open({
      file: paths.conflicts,
      // Tried as a vault first, then a direct target — a two-way direct pair's conflicts share this
      // one store (`#conflicts` below), and `directTargets.getFolder` throws for an id that is not a
      // known target, so it is only called once the vault lookup has already missed. Without this a
      // conflict on a two-way SFTP destination is recorded and then permanently unresolvable —
      // `resolve()` needs a local path to write the kept copy to and finds none.
      localPathFor: (scopeId, pairId) => {
        const vaultPath = vaults.get(scopeId)?.folders.find((pair) => pair.id === pairId)?.localPath;
        if (vaultPath !== undefined) return vaultPath;
        if (directTargets.get(scopeId) === undefined) return undefined;
        return directTargets.getFolder(scopeId, pairId)?.localPath;
      },
    });

    // Deliberately the STOCK launcher, not the (possibly bundle-patched) `cliLauncher` above: login/
    // status/logout are one-shot, not throughput-sensitive, and there is no reason to route anything
    // auth-related through a patched bundle when the unpatched vendor code is right there.
    const session = new ScrambleSession({
      logger: log,
      env,
      binary: stockCliLauncher.binary,
      prefixArgs: stockCliLauncher.prefixArgs,
      ...(isolated ? { stateHome: scrambleHome } : {}),
    });

    const daemon = new Daemon({
      config: options.config,
      logger: log,
      env,
      token: options.token,
      paths,
      settings,
      secrets,
      vaults,
      directTargets,
      machines,
      bridge,
      ...(farm !== undefined ? { farm } : {}),
      ...(farmProxy !== undefined ? { farmProxy } : {}),
      rclone: rcloneDaemon,
      conflicts,
      session,
      ...(options.onRequestExit !== undefined ? { onRequestExit: options.onRequestExit } : {}),
    });
    ref.daemon = daemon;
    try {
      await daemon.#boot();
    } catch (err) {
      // Observed live (2026-07-22): a control socket that failed to bind left `scramble-cli
      // webdav` and `rclone rcd` running, because they are started *before* the listener. A
      // failed start must clean up after itself — an orphaned rcd keeps env-injected vault
      // passwords resident in a process nobody owns, which is exactly what `SupervisedProcess`
      // exists to prevent.
      await daemon.stop().catch(() => undefined);
      throw err;
    }
    return daemon;
  }

  async #boot(): Promise<void> {
    this.#wireEvents();

    for (const repair of this.#settings.repairs) {
      this.#activity.add({ level: 'warn', message: `Settings repaired: ${repair}` });
    }

    // Before anything can sync: a daemon that forgets what it uploaded plans as if the quota were
    // free. `load()` never throws — a missing file is a fresh install and a damaged one is repaired.
    await this.#uploads.load();
    await this.#holds.load();
    await this.#netGate.load();
    // Replay the holds into the scheduler. Without this the pair is due on the next tick and pays
    // for a full two-sided listing to reach the identical refusal — and the user is asked a
    // question they already answered, with no sign the daemon remembers.
    for (const hold of this.#holds.all()) {
      if (hold.until !== undefined) this.#scheduler.pauseUntil(hold.pairId, hold.until);
      else if (hold.acknowledgedAt !== undefined) this.#scheduler.markAwaitingDecision(hold.pairId);
      else this.#scheduler.markAwaitingDecision(hold.pairId, hold.recheckAt);
    }

    try {
      await this.#bridge.start();
      void this.#bridge.waitUntilHealthy(BRIDGE_READY_MS).catch((err: unknown) => {
        this.#log.warn('the Scramble bridge did not become healthy', { error: describe(err) });
      });
    } catch (err) {
      this.#log.warn('could not start the Scramble bridge', { error: describe(err) });
      this.#activity.add({ level: 'error', message: `Bridge did not start: ${describe(err)}` });
    }

    if (this.#farmProxy !== undefined) {
      // Just binds a loopback listener — fast, unlike waiting for bridges to become healthy — so this
      // stays in the critical boot path: applyRemotes() below needs #baseUrl() to be truthful.
      try {
        await this.#farmProxy.start();
      } catch (err) {
        this.#log.warn('could not start the download farm proxy; falling back to the single bridge', {
          error: describe(err),
        });
      }
      // Provisioning N bridges (copy session, spawn, wait healthy) can take real time and — before
      // the primary bridge has ever logged in — may not succeed at all yet. Backgrounded so a
      // not-yet-healthy farm never adds latency to daemon startup; individual slot failures already
      // degrade gracefully (FarmSupervisor's own doc) and the proxy just 503s until they recover.
      void this.#farm?.start().catch((err: unknown) => {
        this.#log.warn('download farm did not start', { error: describe(err) });
      });
    }

    try {
      await this.applyRemotes(true);
    } catch (err) {
      this.#log.warn('could not start rclone', { error: describe(err) });
      this.#activity.add({ level: 'error', message: `rclone did not start: ${describe(err)}` });
    }

    await this.#listen();

    if (this.#settings.device().autoSyncEnabled) {
      this.#scheduler.start();
      this.#directScheduler.start();
      this.#startEventSync();
      this.#startMachineScheduler();
    }
    this.#statusHeartbeat = setInterval(() => this.#statusEvents.request(), STATUS_HEARTBEAT_MS);
    this.#statusHeartbeat.unref?.();
    await this.#startHeartbeat();
    // Warm the account snapshot now, while becoming ready — otherwise the FIRST status poll after a
    // (re)start finds `account()` empty (it refreshes lazily) and a client can't tell "signed in,
    // account still loading" from "logged out". On an already-logged-in restart there is no `login`
    // event to trigger it, so kick it here. Fire-and-forget: `refreshAccount` never throws, and the
    // client render already distinguishes the loading window.
    void this.#session.refreshAccount().then(() => this.#statusDirty());
    this.#ready = true;
    this.#activity.add({ level: 'info', message: `Daemon ${DAEMON_VERSION} started` });
    this.#log.info('daemon ready', {
      configDir: this.#paths.root,
      socket: this.#server?.path,
      tailscale: this.#config.tailscale,
      autoSync: this.#settings.device().autoSyncEnabled,
    });
  }

  async #listen(): Promise<void> {
    const handler = createControlHandler({ ports: this, logger: this.#log });
    const primary = this.#primaryTarget();
    const additional: ControlSocketTarget[] = [];
    if (this.#config.tailscale) {
      additional.push(await tailscaleControlTarget(this.#config.tailscalePort ?? DEFAULT_TAILSCALE_PORT));
    }
    const server = new ControlServer({
      handler,
      target: primary,
      ...(additional.length > 0 ? { additionalTargets: additional } : {}),
      ...(this.#token !== undefined ? { token: this.#token } : {}),
    });
    await server.listen();
    this.#server = server;
    for (const target of [primary, ...additional]) {
      this.#log.info('control API listening', {
        transport: target.kind,
        where: target.kind === 'unix' ? target.path : `${target.host}:${String(target.port)}`,
      });
    }
  }

  #primaryTarget(): ControlSocketTarget {
    const override = this.#config.socketPath;
    if (override === undefined) return controlSocketPath();
    if (process.platform === 'win32') return { kind: 'unix', path: override };
    // `sun_path` is 108 bytes on Linux and 104 on macOS, and Node reports the overflow as a bare
    // `listen EINVAL` that says nothing about lengths (hit for real while smoke-testing from a
    // deep temp directory). Diagnose it here instead.
    if (Buffer.byteLength(override, 'utf8') > 100) {
      throw new ControlError(
        'bad_request',
        `--socket path is too long (${String(Buffer.byteLength(override, 'utf8'))} bytes): a Unix ` +
          'socket path must stay under ~100 bytes. Put it somewhere shallower, e.g. $XDG_RUNTIME_DIR.',
      );
    }
    return { kind: 'unix', path: override, dir: dirname(override) };
  }

  /**
   * Ordered shutdown. Idempotent, and every step is independently guarded: a failure stopping one
   * child must never skip stopping the next — an orphaned `rclone rcd` holds env-injected vault
   * passwords in a process nobody owns any more.
   */
  async stop(): Promise<void> {
    if (this.#stopping !== undefined) return this.#stopping;
    this.#stopping = (async () => {
      this.#log.info('daemon shutting down');
      this.#ready = false;
      this.#scheduler.stop();
      this.#directScheduler.stop();
      this.#stopEventSync();
      this.#stopMachineScheduler();
      this.#bridgeCrashLoopRetry.disarm();
      this.#rcloneCrashLoopRetry.disarm();
      await guard(this.#log, 'stop the heartbeat reporter', () => this.#stopHeartbeat());
      // Before the bridge goes: restic uploads through it, and a child left to discover that on its
      // own would spend its 30 s grace failing rather than releasing the repository lock.
      await guard(this.#log, 'stop the machine backup', () => this.#stopMachineRuns('shutdown'));
      if (this.#statusHeartbeat !== undefined) clearInterval(this.#statusHeartbeat);
      this.#statusEvents.stop();
      this.#progress.stop();
      await guard(this.#log, 'close the control server', async () => {
        await this.#server?.close();
        this.#server = undefined;
      });
      // Drain any remote-apply still in flight before touching rclone. `applyRemotes` →
      // `restartWithEnv` stops rclone and then spawns a *fresh* `rclone rcd`; a request whose client
      // disconnected keeps its handler running after `server.close()` returns, so without this fence
      // that respawn could land *after* the `stop rclone` step below and orphan an rcd carrying
      // env-injected vault passwords. The control server is already closed, so no new apply can start.
      await this.#applyingRemotes.catch(() => undefined);
      // Jobs first, then the processes they talk to: cancelling after killing rclone would leave
      // the engine waiting on children that are already gone.
      await guard(this.#log, 'stop in-flight sync jobs', () => this.#engine.stop());
      await guard(this.#log, 'stop in-flight direct-sync jobs', () => this.#directEngine.stop());
      await guard(this.#log, 'stop rclone', () => this.#rclone.stop());
      if (this.#farmProxy !== undefined) {
        await guard(this.#log, 'stop the download farm proxy', () => this.#farmProxy?.stop() ?? Promise.resolve());
      }
      if (this.#farm !== undefined) {
        await guard(this.#log, 'stop the download farm', () => this.#farm?.stop() ?? Promise.resolve());
      }
      await guard(this.#log, 'stop the Scramble bridge', () => this.#bridge.stop());
      this.#session.dispose();
      await guard(this.#log, 'flush settings', () => this.#settings.flush());
      this.#log.info('daemon stopped');
    })();
    return this.#stopping;
  }

  /**
   * Voluntary shutdown, safe to call from a control-API request (see `handler.ts`'s
   * `daemon.shutdown`). Unlike a signal from outside the process, this can afford to let an
   * already-running sync job finish naturally instead of cancelling it — which matters most on
   * Windows, where these children are windowless console processes and `SupervisedProcess`'s own
   * kill-tree path is **always** forceful (see its module doc) — there is no OS-level cooperative
   * stop to fall back on there at all. Draining here, entirely from inside the daemon's own process,
   * is the only way to get a genuinely graceful stop on every platform.
   *
   * Returns immediately; the actual drain, teardown and process exit happen in the background. That
   * ordering is deliberate and safe: the control server is not touched until deep inside `stop()`,
   * which this method's continuation reaches only after the drain — long after the HTTP response for
   * *this* request has been handed to the socket, and `http.Server.close()` itself only stops
   * accepting new connections, it does not cut off a response already in flight.
   */
  requestGracefulShutdown(timeoutMs: number): { accepted: boolean } {
    if (this.#shutdownRequested) return { accepted: false };
    this.#shutdownRequested = true;
    void this.#drainThenRequestExit(timeoutMs);
    return { accepted: true };
  }

  isShuttingDown(): boolean {
    return this.#shutdownRequested;
  }

  async #drainThenRequestExit(timeoutMs: number): Promise<void> {
    this.#log.info('graceful shutdown requested — draining active sync jobs before exit', { timeoutMs });
    this.#scheduler.stop();
    this.#directScheduler.stop();
    this.#stopEventSync();
    this.#stopMachineScheduler();
    this.#bridgeCrashLoopRetry.disarm();
    this.#rcloneCrashLoopRetry.disarm();
    // Stopped rather than drained, unlike a sync job: a whole-machine capture runs for hours, so
    // waiting for one would turn every shutdown into a timeout — and stopping it costs nothing,
    // because restic keeps every pack it has uploaded and the next run continues from there.
    await this.#stopMachineRuns('shutdown').catch((err: unknown) => {
      this.#log.warn('stopping the machine backup failed; shutting down anyway', {
        error: describe(err),
      });
    });
    // Both engines drain CONCURRENTLY, bounded by the same `timeoutMs` — sequential awaits here
    // would let a slow drain on one engine double the caller's configured budget on the other.
    const [{ drained }, { drained: directDrained }] = await Promise.all([
      this.#engine.quiesce(timeoutMs).catch((err: unknown) => {
        this.#log.warn('draining active sync jobs failed; shutting down anyway', { error: describe(err) });
        return { drained: false };
      }),
      this.#directEngine.quiesce(timeoutMs).catch((err: unknown) => {
        this.#log.warn('draining active direct-sync jobs failed; shutting down anyway', {
          error: describe(err),
        });
        return { drained: false };
      }),
    ]);
    if (!drained) {
      this.#log.warn('a sync job had not finished by the drain deadline — it was cancelled instead');
    }
    if (!directDrained) {
      this.#log.warn('a direct-sync job had not finished by the drain deadline — it was cancelled instead');
    }
    await this.stop();
    this.#onRequestExit?.();
  }

  /**
   * Best-effort **synchronous** SIGKILL of every child the daemon owns (`rclone rcd`, the Scramble
   * bridge). For the process wrapper's `process.exit()` backstops and its `process.on('exit')` hook
   * only — the orderly path is {@link stop}. Safe to call after a clean stop (the children are gone,
   * so it no-ops). Without it, a shutdown timeout or a second Ctrl-C would `process.exit()` while a
   * child is still alive, leaking a process that holds env-injected vault passwords.
   */
  killChildrenNow(): void {
    this.#rclone.process?.killTreeSync();
    this.#bridge.process?.killTreeSync();
    this.#farm?.killAllTreesSync();
    // An orphaned restic is worse than an orphaned rclone: it keeps uploading at full speed with
    // nothing left to brake it, against an account-wide daily allowance. It also leaves the
    // repository lock behind — but a lock costs one delayed run, and an unbraked upload costs the
    // day.
    for (const active of this.#machineRuns.values()) killResticTreeSync(active.run.pid);
  }

  /**
   * Is anything currently putting load on the ONE bridge core (ADR-0011)?
   *
   * This is the signal `BridgeSupervisor` uses to tell "busy" from "dead": a health probe issued
   * while the core is saturated queues behind the traffic and times out, and `verdictForProbe`
   * only forgives that timeout while this returns true. Answer it too narrowly and a perfectly
   * healthy bridge is declared unreachable and restarted out from under the very transfer that was
   * saturating it.
   *
   * It asked ONLY `#engine.hasRunningJob()` until 2026-09-11, which was correct when folder syncs
   * were the only thing here — machine backups came later and never got added. So a multi-day
   * restic seed (which reaches Scramble as `rclone:<base>:…`, i.e. straight through this bridge)
   * saturated the core while this answered *false*, turning every probe timeout into "Bridge
   * unhealthy" — a desktop notification and a restart of a bridge that was doing exactly its job.
   * Observed live mid-seed: `unreachable` at 20:36:36, `healthy` again 4 s later.
   *
   * Restores count for the same reason backups do, and `#machineStarting` is included because
   * `#machineRuns` is only populated several awaits after a run is allowed to start.
   *
   * `#directEngine` is deliberately absent: a direct SFTP target never touches the bridge, which
   * is the whole reason it is a second engine.
   */
  #loadsTheBridge(): boolean {
    return this.#engine.hasRunningJob() || this.#machineBackupActive() || this.#restoreActive();
  }

  /** Whether a restore holds the one bridge — running, or past its checks and about to. */
  #restoreActive(): boolean {
    return this.#restoreRuns.size > 0 || this.#restoreStarting > 0;
  }

  /**
   * Whether this run is frozen at the brake and meant to stay so.
   *
   * NOT merely `suspended !== undefined`: stopping a suspended run wakes restic first (it has to, to
   * let it remove its repository lock), and from that moment until it settles the process is awake
   * and may be finishing a pack. A run on its way out is a running run for every "is the bridge
   * free" question.
   */
  #isAsleep(active: ActiveMachineRun): boolean {
    return active.suspended !== undefined && active.run.stopRequested() === undefined;
  }

  /**
   * Whether a machine backup is using the one bridge right now — starting, or running and awake.
   *
   * A SUSPENDED run is not: its restic is frozen and sends nothing. That is what lets another
   * machine's daily backup (or a restore) take its turn while a multi-week seed waits for tomorrow's
   * allowance, instead of the seed holding the slot for as long as it exists. The reverse is
   * enforced where a suspended run is woken: never while this says the bridge is taken.
   */
  #machineBackupActive(): boolean {
    if (this.#machineStarting !== undefined) return true;
    for (const active of this.#machineRuns.values()) {
      if (!this.#isAsleep(active)) return true;
    }
    return false;
  }

  // ── event fan-out ──────────────────────────────────────────────────────────

  #emit(event: ControlEvent): void {
    this.#server?.broadcast(event);
  }

  #statusDirty(): void {
    this.#statusCache = undefined;
    this.#statusEvents.request();
  }

  #wireEvents(): void {
    this.#activity.on((entry) => this.#emit({ type: 'activity', entry }));

    this.#vaults.on((event) => {
      if (event.type === 'vault-state') {
        this.#emit({ type: 'vault.state', vaultId: event.vaultId, state: mapVaultState(event.state) });
      }
      this.#statusDirty();
    });

    // Any direct target/pair change may change which pairs are event-driven or how their ssh
    // sessions connect; `refresh()` restarts exactly the pairs whose effective config changed.
    this.#directTargets.on(() => this.#eventSync.refresh());

    this.#engine.on((event) => {
      switch (event.type) {
        case 'job.queued':
        case 'job.started':
          // Measure the source folder so the GUI can show overall "how much is over there", not
          // just this run's bytes. Fire-and-forget by design — see `#noteSourceSize`.
          this.#noteSourceSize(this.#localPathFor(event.job.vaultId, event.job.pairId));
          this.#progress.push(mapProgress(event.job.progress));
          this.#statusDirty();
          break;
        case 'progress':
          // Every frame feeds the discovery-settled tracker; the enriched copy is what clients see,
          // so the live stream and the polled status agree on whether the overall reading is ready.
          this.#noteRunTotal(event.progress.jobId, event.progress.totalBytes);
          this.#progress.push(
            this.#progressWithSource(
              event.progress,
              this.#localPathFor(event.progress.vaultId, event.progress.pairId),
            ),
          );
          break;
        case 'conflict.new':
          this.#emit({ type: 'conflict.new', conflict: mapConflict(event.conflict) });
          this.#activity.add({
            level: 'warn',
            vaultId: event.conflict.vaultId,
            pairId: event.conflict.pairId,
            message: `Conflict on ${event.conflict.path} — both versions were kept, choose one`,
          });
          this.#statusDirty();
          break;
        case 'job.finished': {
          const result = event.result;
          this.#recordUploads(result);
          // The run is over, so its discovery tracking has nothing left to describe — dropped here
          // rather than left to accumulate one entry per job for the daemon's lifetime.
          this.#runTotals.delete(result.progress.jobId);
          this.#progress.push(mapProgress(result.progress));
          this.#activity.add({
            // A declined or quota-paused run is NOT an error. Logging a deliberate, correct refusal
            // at `error` is what put a red line in the Activity screen for something that worked
            // exactly as designed.
            level: activityLevelFor(result),
            vaultId: result.vaultId,
            pairId: result.pairId,
            message: `${labelForKind(result.kind)}: ${result.message}`,
          });
          // A real failure's `message` is rclone's own one-line summary — usually just the reason
          // ("object not found"), never the file it happened to. The `activity` feed is in-memory
          // only and gone on restart; this is the ONE place that failure's `logTail` (which now
          // carries the object path per error line, see `logParse.ts`) reaches the durable NDJSON
          // log. Found live 2026-09-09: a recurring "object not found" on a 4,600-file folder with
          // no way to tell which file, across two separate investigations, before this existed.
          if (!result.ok && result.logTail.length > 0) {
            this.#log.warn('folder sync failed', {
              vaultId: result.vaultId,
              pairId: result.pairId,
              reason: result.message,
              logTail: result.logTail.slice(-15),
            });
          }
          // Hold bookkeeping lives here rather than in the scheduler because `job.finished` fires
          // for EVERY trigger — manual, scheduled, CLI, another device. The scheduler only sees the
          // runs it started itself, so a "Sync now" refusal would otherwise record nothing at all,
          // which is exactly the moment someone is standing at the screen waiting to be asked.
          void this.#recordHold(result);
          this.#statusDirty();
          break;
        }
      }
    });

    // Direct-target jobs: progress + activity only. Deliberately does NOT call `#recordUploads`
    // (no Scramble quota is spent) or `#recordHold` (no quota hold or staging — that stays true even
    // for a two-way direct pair, which DOES keep a bisync baseline, just not a quota-metered one) —
    // see the `#directEngine` field doc for why sharing either would reintroduce the exact coupling a
    // second engine exists to avoid.
    this.#directEngine.on((event) => {
      switch (event.type) {
        case 'job.queued': {
          const pending = this.#eventLaunchPending.get(event.job.pairId);
          if (pending !== undefined) {
            // A NEW job created by an event launch (see `#eventLaunchPending`).
            this.#eventLaunched.add(event.job.pairId);
            this.#activity.add({
              level: 'info',
              vaultId: event.job.vaultId,
              pairId: event.job.pairId,
              message: `Sync started by: ${coreDirectEvents.describeReasons(pending)}`,
            });
          } else if (
            // The scheduler's run of an event-driven pair IS the safety net — say so, so the log
            // reads "started by: …" for every automatic run of such a pair, not only the edge ones.
            event.job.trigger === 'schedule' &&
            !this.#eventLaunched.has(event.job.pairId) &&
            this.#eventSync.hasEdges(event.job.pairId)
          ) {
            this.#activity.add({
              level: 'info',
              vaultId: event.job.vaultId,
              pairId: event.job.pairId,
              message: 'Sync started by: safety interval',
            });
          }
          this.#noteSourceSize(this.#localPathFor(event.job.vaultId, event.job.pairId));
          this.#progress.push(mapProgress(event.job.progress));
          this.#statusDirty();
          break;
        }
        case 'job.started':
          this.#noteSourceSize(this.#localPathFor(event.job.vaultId, event.job.pairId));
          this.#progress.push(mapProgress(event.job.progress));
          this.#statusDirty();
          break;
        case 'progress':
          // Every frame feeds the discovery-settled tracker; the enriched copy is what clients see,
          // so the live stream and the polled status agree on whether the overall reading is ready.
          this.#noteRunTotal(event.progress.jobId, event.progress.totalBytes);
          this.#progress.push(
            this.#progressWithSource(
              event.progress,
              this.#localPathFor(event.progress.vaultId, event.progress.pairId),
            ),
          );
          break;
        case 'conflict.new':
          // Reachable for real now: a two-way (`mode: 'sync'`) direct pair detects conflicts exactly
          // like a vault pair. Handled here (not ignored) is what makes `ConflictStore.localPathFor`'s
          // direct-target fallback matter — without this, a direct-pair conflict would never even
          // reach the point where that lookup runs.
          this.#emit({ type: 'conflict.new', conflict: mapConflict(event.conflict) });
          this.#statusDirty();
          break;
        case 'job.finished': {
          const result = event.result;
          this.#runTotals.delete(result.progress.jobId);
          // The terminal frame, and it is NOT optional: `ProgressThrottle` lets a terminal phase
          // bypass the throttle precisely so a client never keeps a finished transfer on screen,
          // and a settled job leaves `engine.jobFor()` — so `status()` cannot supply it either.
          // Omitting this left a completed direct sync rendering as "Sending…" until the next run.
          this.#progress.push(mapProgress(result.progress));
          this.#activity.add({
            level: activityLevelFor(result),
            // `vaultId` repurposed to carry the direct target's id — see the IPC contract's note on
            // `ControlEvent`'s `sync.progress`/`activity` reuse.
            vaultId: result.vaultId,
            pairId: result.pairId,
            message: `${labelForKind(result.kind)}: ${result.message}`,
          });
          void this.#directTargets
            .recordSyncResult(result.vaultId, result.pairId, {
              at: result.finishedAt,
              ok: result.ok,
              message: result.message,
              // Same distinction `activityLevelFor` makes when it logs a cancel at `info` rather
              // than `error` — carried to the client so the row can agree with the log.
              ...(result.failure === 'cancelled' ? { cancelled: true } : {}),
            })
            .catch((err: unknown) =>
              this.#log.warn('could not persist a direct-sync result', { error: describe(err) }),
            );
          this.#eventLaunched.delete(result.pairId);
          if (result.ok) this.#eventBlockedNoted.delete(result.pairId);
          // After-change hook + the one collapsed follow-up run. Any job counts — scheduled, manual
          // or event-started — because any of them can be the one that changed files.
          this.#eventSync.jobFinished(result.pairId, {
            ok: result.ok,
            changed: coreSync.resultChangedFiles(result),
            ...(result.failure === 'cancelled' ? { cancelled: true } : {}),
          });
          this.#statusDirty();
          break;
        }
      }
    });

    this.#bridge.on('state', (condition) => {
      // One slow second chance for a crash-looping bridge (see #retryBridgeAfterCrashLoop): arm on
      // the `crash-loop` trip, disarm on ANY other condition — a healthy bridge, the `starting` of
      // a manual restart or a login, `logged-out`/`auth-failed`/`upstream-down` (none of which a
      // restart can fix), and `stopped` during shutdown.
      if (condition === 'crash-loop') this.#bridgeCrashLoopRetry.arm();
      else this.#bridgeCrashLoopRetry.disarm();
      this.#emit({ type: 'bridge.status', bridge: mapBridge(this.#bridge.status()) });
      this.#activity.add({
        // `saturated` is a working state, not a warning — see BridgeSupervisor's BridgeProbe docs.
        level:
          condition === 'healthy' ||
          condition === 'saturated' ||
          condition === 'starting' ||
          condition === 'stopped'
            ? 'info'
            : 'warn',
        message:
          condition === 'saturated'
            ? 'Scramble bridge: busy transferring (health probe queued behind transfers)'
            : condition === 'upstream-down'
              ? 'Scramble Cloud is down — waiting for it to come back, nothing to fix on this device'
              : `Scramble bridge: ${condition}`,
      });
      this.#statusDirty();
    });
    this.#bridge.on('logged-out', ({ detail }) => {
      this.#activity.add({ level: 'error', message: `Not logged in to Scramble Cloud (${detail})` });
      this.#statusDirty();
    });
    // stderr at warn (rate-capped), stdout at debug — see bridgeLog.ts for why.
    const bridgeLog = new BridgeLogForwarder(this.#log);
    this.#bridge.on('log', (entry) => bridgeLog.forward(entry));

    this.#rclone.on('ready', () => {
      this.#rcloneCrashLoopRetry.disarm();
      void this.#refreshRcloneVersion();
      this.#statusDirty();
    });
    this.#rclone.on('exit', (info) => {
      if (!info.expected) {
        this.#activity.add({ level: 'warn', message: 'rclone exited unexpectedly; restarting' });
      }
      this.#statusDirty();
    });
    this.#rclone.on('crash-loop', () => {
      this.#activity.add({ level: 'error', message: 'rclone is crash-looping; restarts disabled' });
      this.#rcloneCrashLoopRetry.arm();
      this.#statusDirty();
    });
    this.#rclone.on('log', (entry) => this.#log.debug('rclone', { line: entry.line }));
  }

  // ── crash-loop second chances ──────────────────────────────────────────────

  /**
   * The one slow retry a crash-looping bridge gets, one {@link CRASH_LOOP_RETRY_INTERVAL_MS} slot
   * after the breaker tripped — the hands-free version of pressing "Restart bridge": clear the
   * breaker, then start (the supervisor replaces a crash-looped child rather than no-op'ing on it).
   *
   * A retry whose bridge starts and dies again re-trips the breaker, and THAT fresh `crash-loop`
   * event is what re-arms the next slot — so two attempts are always a full interval apart and this
   * can never become a tight loop. A retry whose start throws without spawning (e.g. the bridge
   * password is gone) is not re-armed: that needs a human.
   */
  async #retryBridgeAfterCrashLoop(attempt: number): Promise<void> {
    const condition = this.#bridge.condition;
    if (bridgeRetryBlocked(condition)) {
      // None of these is a crash loop and a restart cannot fix any of them. Normally the state
      // event that set the condition already disarmed this timer; reaching here means it changed
      // without one, so skip the slot (no attempt is counted or announced) and look again later —
      // login and upstream recovery disarm us via their own state events.
      this.#bridgeCrashLoopRetry.arm();
      return;
    }
    this.#activity.add({
      level: 'info',
      message: `retrying the bridge after a crash loop (attempt ${String(attempt)})`,
    });
    this.#log.info('retrying the bridge after a crash loop', { attempt });
    try {
      this.#bridge.process?.resetCrashLoop();
      await this.#bridge.start();
    } catch (err) {
      this.#log.warn('bridge crash-loop retry failed to start', { error: describe(err) });
    }
  }

  /**
   * rclone's half of the crash-loop second chance: one forced `applyRemotes(true)` per slot, which
   * is the documented restart path — it stops the crash-looped rcd and spawns a fresh one (via
   * `RcloneDaemon.restartWithEnv`). Same loop-safety as {@link Daemon.#retryBridgeAfterCrashLoop}:
   * only a fresh `crash-loop` event re-arms the next slot.
   */
  async #retryRcloneAfterCrashLoop(attempt: number): Promise<void> {
    this.#activity.add({
      level: 'info',
      message: `retrying rclone after a crash loop (attempt ${String(attempt)})`,
    });
    this.#log.info('retrying rclone after a crash loop', { attempt });
    try {
      await this.applyRemotes(true);
    } catch (err) {
      this.#log.warn('rclone crash-loop retry failed', { error: describe(err) });
    }
  }

  // ── rclone remotes ─────────────────────────────────────────────────────────

  /**
   * Rebuild the remote environment for the currently-unlocked vaults and (re)start `rclone rcd`.
   *
   * Serialised, and skipped entirely when the fingerprint has not moved: an rcd restart drains and
   * kills every in-flight rc job, so doing it on an unrelated settings write would be a
   * self-inflicted outage.
   */
  async applyRemotes(force = false): Promise<void> {
    const run = this.#applyingRemotes.then(async () => {
      const built = await this.#buildRemoteEnv();
      // Same source as #baseRemoteInput() — a farm proxy starting/stopping must trip this
      // fingerprint too, or rclone would keep pointing at a now-stale URL.
      const fingerprint = JSON.stringify([this.#baseUrl(), built.baseRemote, Object.keys(built.remoteNames).sort()]);
      if (!force && fingerprint === this.#remoteFingerprint && this.#rclone.isRunning) return;
      this.#remoteFingerprint = fingerprint;
      await this.#rclone.restartWithEnv(built.env);
      void this.#refreshRcloneVersion();
    });
    this.#applyingRemotes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #buildRemoteEnv(): Promise<coreTransport.VaultRemoteEnv> {
    const unlocked = this.#vaults.list().filter((vault) => this.#vaults.state(vault.id) === 'unlocked');
    const vaults: coreTransport.UnlockedVaultRemote[] = [];
    for (const vault of unlocked) {
      try {
        if (vault.encryption === 'scramble') {
          // No layer of ours (ADR-0014) — nothing to fetch from the SecretStore, and asking would
          // throw. Scramble Cloud's own E2E encryption is what protects this vault's contents.
          vaults.push({
            vaultId: vault.id,
            remotePath: vault.scrambleRemotePath,
            encryption: 'scramble',
          });
          continue;
        }
        const material = await this.#vaults.cryptMaterial(vault.id);
        vaults.push({
          vaultId: vault.id,
          remotePath: vault.scrambleRemotePath,
          encryption: 'passphrase',
          crypt: vault.crypt,
          obscuredPassword: material.obscuredPassword,
          obscuredPassword2: material.obscuredPassword2,
        });
      } catch (err) {
        // One unreadable key must not cost every other vault its remote.
        this.#log.warn('skipping a vault while building the rclone environment', {
          vaultId: vault.id,
          error: describe(err),
        });
      }
    }
    return coreTransport.buildVaultRemoteEnv({ base: await this.#baseRemoteInput(), vaults });
  }

  /**
   * The farm proxy, when running, presents the identical WebDAV surface as a single bridge on one
   * URL — every rclone remote (persistent rcd config AND one-shot sync-job env) is built from exactly
   * this value, so this one method is the entire integration seam (`BridgeFarmProxy`'s own module
   * doc). Deliberately tolerant of `#farmProxy.url` throwing (it does before `start()`): `#boot()`
   * always starts it before any caller of this method runs, but if that start itself failed, falling
   * back to `#bridge.url` here — rather than propagating the throw — is what keeps a broken farm
   * proxy from taking down every sync on the device.
   */
  #baseUrl(): string {
    try {
      return this.#farmProxy?.url ?? this.#bridge.url;
    } catch {
      return this.#bridge.url;
    }
  }

  async #baseRemoteInput(): Promise<coreTransport.BaseRemoteInput & { name?: string }> {
    const password = await this.#secrets.get(coreTransport.BRIDGE_SECRET_REF);
    if (password === null || password.length === 0) {
      throw new ControlError('bridge_down', 'no Scramble bridge password is stored on this device');
    }
    return {
      url: this.#baseUrl(),
      user: coreTransport.DEFAULT_BRIDGE_USER,
      obscuredPass: coreTransport.obscure(password),
    };
  }

  /**
   * The environment for one vault's sync job — a complete child environment (rclone is spawned
   * with it verbatim), carrying exactly one vault's crypt key.
   *
   * Throws for a locked or ciphertext-only vault: this is the sync engine's only gate on key
   * state, so it must not be able to succeed for a vault the user has locked.
   */
  async resolveSyncTarget(vaultId: string): Promise<coreSync.SyncTarget> {
    const vault = this.#vaults.require(vaultId);
    let remote: coreTransport.UnlockedVaultRemote;
    if (vault.encryption === 'scramble') {
      remote = { vaultId: vault.id, remotePath: vault.scrambleRemotePath, encryption: 'scramble' };
    } else {
      // Still the sync engine's only gate on key state for a passphrase vault: this throws for a
      // locked or ciphertext-only one, so a job cannot start against a vault the user has locked.
      const material = await this.#vaults.cryptMaterial(vaultId);
      remote = {
        vaultId: vault.id,
        remotePath: vault.scrambleRemotePath,
        encryption: 'passphrase',
        crypt: vault.crypt,
        obscuredPassword: material.obscuredPassword,
        obscuredPassword2: material.obscuredPassword2,
      };
    }
    const built = coreTransport.buildVaultRemoteEnv({
      base: await this.#baseRemoteInput(),
      vaults: [remote],
    });
    const remoteName = built.remoteNames[vaultId];
    if (remoteName === undefined) {
      throw new ControlError('internal', 'could not derive an rclone remote for that vault');
    }
    return {
      remoteName,
      env: coreRclone.buildRcloneEnv(built.env, {}, this.#env),
      // Scramble's bridge cannot store a non-BMP filename; these files stay off the cloud copy
      // and keep going to the SFTP mirror and the restore points, which can. NOT set on
      // `resolveDirectTarget` for that reason — see the constant's own doc.
      excludes: coreRclone.WEBDAV_UNSYNCABLE_NAME_EXCLUDES,
    };
  }

  /**
   * The environment for one direct target's sync job.
   *
   * Unlike {@link resolveSyncTarget}, this never touches the bridge, `#baseRemoteInput()`, or any
   * base/crypt remote layering — a direct target's `sftp` remote is self-contained (host/user/key
   * only), so `DirectRemotes.buildDirectTargetRemoteEnv` is the whole answer.
   */
  async resolveDirectTarget(targetId: string): Promise<coreSync.SyncTarget> {
    const target = this.#directTargets.require(targetId);
    const built = coreTransport.buildDirectTargetRemoteEnv(target);
    return {
      remoteName: built.remoteName,
      env: coreRclone.buildRcloneEnv(built.env, {}, this.#env),
      // An sftp remote is rooted at the whole SSH filesystem, not at anything LowScramble owns —
      // so backup-mode deletions must be parked under the folder this target manages rather than
      // at that root (which on a Synology is the volume root, beside the shares). See
      // `BackupArgsInput.trashRoot`.
      ...(target.defaultRemoteBasePath !== '' ? { trashRoot: target.defaultRemoteBasePath } : {}),
      ...(target.transfers !== undefined ? { transfers: target.transfers } : {}),
    };
  }

  /** Destroy a vault's ciphertext in Scramble Cloud. Invoked by `VaultManager.remove`. */
  async destroyVaultRemote(vault: Vault): Promise<void> {
    const client = this.#rclone.client;
    if (client === null) {
      throw new ControlError(
        'rclone_failed',
        'rclone is not running, so the remote copy cannot be deleted — refusing to drop the local key',
      );
    }
    const base = coreTransport.DEFAULT_BASE_REMOTE_NAME;
    this.#log.warn('purging a vault from Scramble Cloud', {
      vaultId: vault.id,
      remotePath: vault.scrambleRemotePath,
    });
    await client.call('operations/purge', { fs: `${base}:`, remote: vault.scrambleRemotePath });
  }

  async #refreshRcloneVersion(): Promise<void> {
    const client = this.#rclone.client;
    if (client === null) return;
    try {
      const version = await client.version();
      this.#rcloneVersion = version.version;
    } catch (err) {
      this.#log.debug('could not read the rclone version', { error: describe(err) });
    }
  }

  #plan(): coreSync.SchedulerPlan {
    const device = this.#settings.device();
    const defaults = this.#settings.global().defaults;
    return {
      autoSyncEnabled: device.autoSyncEnabled,
      vaults: this.#vaults.list().map((vault) => {
        const interval = vault.schedule.intervalSeconds ?? defaults.syncIntervalSeconds;
        return {
          vaultId: vault.id,
          ...(interval > 0 ? { intervalSeconds: interval } : {}),
          pairs: vault.folders,
          unlocked: this.#vaults.state(vault.id) === 'unlocked',
        };
      }),
    };
  }

  /**
   * `Scheduler.plan()` for `#directScheduler`. Shaped exactly like `#plan()` — `Scheduler` has no
   * notion of a direct target, only of a "vault" bucket of `FolderPair`s — so each direct target
   * becomes one `ScheduledVault` keyed by its own id (the same reuse `toFolderPair`'s progress/
   * `vaultId` slot already relies on) and `unlocked: true` always, since a direct target has no lock
   * state at all.
   */
  #directPlan(): coreSync.SchedulerPlan {
    return {
      autoSyncEnabled: this.#settings.device().autoSyncEnabled,
      vaults: directPlanBuckets(
        this.#directTargets.list(),
        (targetId) => this.#directTargets.listFolders(targetId),
        this.#settings.global().defaults.syncIntervalSeconds,
        // Only an edge that is actually armed moves a pair to the safety interval — see
        // `DirectEventSync.hasEdges`. False for everything while event sync is stopped.
        (pair) => this.#eventSync.hasEdges(pair.id),
      ),
    };
  }

  // ── event-triggered direct sync ────────────────────────────────────────────

  #startEventSync(): void {
    this.#eventSync.start();
    // Settings can change behind DirectTargetManager's back (a folder's master `enabled` switch is
    // written by the folder API) — a cheap in-memory re-read catches that. Changes made through
    // DirectTargetManager are picked up at once by the listener registered in `#wireEvents()`.
    if (this.#eventRefreshTimer === undefined) {
      this.#eventRefreshTimer = setInterval(() => this.#eventSync.refresh(), EVENT_SYNC_REFRESH_MS);
      this.#eventRefreshTimer.unref?.();
    }
  }

  #stopEventSync(): void {
    this.#eventSync.stop();
    if (this.#eventRefreshTimer !== undefined) clearInterval(this.#eventRefreshTimer);
    this.#eventRefreshTimer = undefined;
  }

  /** Every direct pair that carries an `events` block, as `DirectEventSync` sees it. */
  #eventPairSpecs(): coreDirectEvents.EventPairSpec[] {
    const out: coreDirectEvents.EventPairSpec[] = [];
    for (const pair of this.#directTargets.listAllFolders()) {
      if (pair.events === undefined) continue;
      out.push({
        targetId: pair.targetId,
        pairId: pair.id,
        localPath: pair.localPath,
        excludes: pair.excludes,
        enabled: pair.enabled,
        events: pair.events,
      });
    }
    return out;
  }

  /**
   * Start a run because an edge fired. Deliberately NOT `directSyncNow()`: that is the user's
   * "Sync now", which resets the scheduler's backoff and un-parks a failing pair — a stream of
   * hints must never do that. A pair that needs the user (needs a resync, hit bisync's safety
   * abort, failed its access check, or was parked after repeated failures) is left alone, with
   * one activity line, until a run succeeds again.
   */
  async #launchDirectForEvent(
    targetId: string,
    pairId: string,
    reasons: coreDirectEvents.EventSyncReason[],
  ): Promise<coreDirectEvents.PairLaunchResult> {
    if (!this.#settings.device().autoSyncEnabled || this.#shutdownRequested) return 'skipped';
    const pair = this.#directTargets.getFolder(targetId, pairId);
    if (pair === undefined || !pair.enabled) return 'skipped';
    // `'busy'`, never a silent return: the trigger then rides on that job's end (one follow-up).
    if (this.#directEngine.isBusy(pairId)) return 'busy';
    const last = this.#directEngine.lastResult(pairId);
    const folderPair = toFolderPair(pair);
    const blocked =
      this.#directScheduler.isParked(pairId)
        ? 'it was paused after repeated failures'
        : last?.needsResync === true ||
            last?.failure === 'needs-resync' ||
            last?.failure === 'access-check' ||
            (await this.#directEngine.needsResync(targetId, folderPair))
          ? 'it needs a resync'
          : last?.failure === 'safety-abort'
            ? 'its last run stopped at the deletion safety limit'
            : undefined;
    if (blocked !== undefined) {
      if (!this.#eventBlockedNoted.has(pairId)) {
        this.#eventBlockedNoted.add(pairId);
        this.#activity.add({
          level: 'warn',
          vaultId: targetId,
          pairId,
          message: `Event-triggered sync skipped: ${blocked}. Use Sync now or Resync once it is sorted.`,
        });
      }
      return 'skipped';
    }
    if (this.#directEngine.isBusy(pairId)) return 'busy'; // a job started during the await above
    // "Sync started by" is logged by the `job.queued` handler, and only if this call really
    // created a job (see `#eventLaunchPending`).
    this.#eventLaunchPending.set(pairId, reasons);
    let promise: Promise<coreSync.SyncJobResult>;
    try {
      promise = this.#directEngine.run({ vaultId: targetId, pair: folderPair, trigger: 'schedule' });
    } finally {
      this.#eventLaunchPending.delete(pairId);
    }
    const created = this.#eventLaunched.has(pairId);
    promise.catch((err: unknown) => {
      this.#eventLaunched.delete(pairId);
      this.#log.warn('event-triggered direct sync failed', { error: describe(err) });
    });
    return created ? 'started' : 'busy';
  }

  /**
   * A pair's edges went live or dead: it changes scheduler bucket (safety vs normal interval), so
   * forget its due time — the next tick re-arms it, jittered, at the new interval. A PARKED pair is
   * left alone: a flapping hint session must never un-park a pair that failed for real.
   */
  #onEventEdgesChanged(targetId: string, pairId: string, live: boolean): void {
    if (!this.#directScheduler.isParked(pairId)) this.#directScheduler.reset(pairId);
    this.#activity.add({
      level: 'info',
      vaultId: targetId,
      pairId,
      message: live
        ? 'Event triggers live — the timer is now only a slow safety net'
        : 'Event triggers not live — back to the normal sync interval',
    });
  }

  // ── DaemonPorts: status & session ──────────────────────────────────────────

  async status(force = false): Promise<DaemonStatus> {
    const cached = this.#statusCache;
    if (!force && cached !== undefined && Date.now() - cached.at < STATUS_CACHE_MS) {
      return cached.status;
    }

    const session = await this.#session.status();
    const bridgeStatus = this.#bridge.status();
    const issues: string[] = [];

    const vaults: VaultStatus[] = [];
    for (const vault of this.#vaults.list()) {
      const folders: FolderPairStatus[] = [];
      for (const pair of vault.folders) {
        folders.push(await this.#pairStatus(vault, pair));
      }
      const lastSync = folders
        .map((folder) => folder.lastSync)
        .filter((value): value is NonNullable<FolderPairStatus['lastSync']> => value !== undefined)
        .sort((a, b) => (a.at < b.at ? 1 : -1))[0];
      vaults.push({
        id: vault.id,
        name: vault.name,
        state: mapVaultState(this.#vaults.state(vault.id)),
        encryption: vault.encryption,
        scrambleRemotePath: vault.scrambleRemotePath,
        folders,
        ...(lastSync !== undefined ? { lastSync } : {}),
        totalConflicts: folders.reduce((sum, folder) => sum + folder.conflictCount, 0),
      });
    }

    const directTargets = await this.#directTargetStatuses();
    const machineBackups = this.#machineStatuses();

    if (!session.loggedIn) issues.push('Not logged in to Scramble Cloud — run `lowscramble login`.');
    if (!bridgeStatus.healthy) {
      issues.push(
        bridgeStatus.condition === 'upstream-down'
          ? // The supervisor's own sentence already says it is Scramble and not this device.
            (bridgeStatus.lastError ?? 'Scramble Cloud is down — nothing is wrong on this device')
          : `Scramble bridge is ${bridgeStatus.condition}${
              bridgeStatus.lastError !== undefined ? `: ${bridgeStatus.lastError}` : ''
            }`,
      );
    }
    if (!this.#rclone.isRunning) issues.push('rclone is not running — syncs cannot start.');
    if (!this.#secrets.isUnlocked()) issues.push('The keystore is locked — no vault can be unlocked.');

    const health = this.#health(session.loggedIn, bridgeStatus.condition, issues);
    const account = this.#session.account();
    const status: DaemonStatus = {
      version: DAEMON_VERSION,
      // Omitted rather than sent as `undefined`: `exactOptionalPropertyTypes` aside, an unstamped
      // build should look identical on the wire to an older daemon that has no such field, because
      // a client must handle both the same way.
      ...(DAEMON_BUILD !== undefined ? { build: DAEMON_BUILD } : {}),
      health,
      host: hostname(),
      platform: process.platform,
      loggedIn: session.loggedIn,
      ...(account !== undefined ? { account } : {}),
      upload: this.#uploadStatus(),
      bridge: mapBridge(bridgeStatus),
      rclone: {
        running: this.#rclone.isRunning,
        ...(this.#rcloneVersion !== undefined ? { version: this.#rcloneVersion } : {}),
        ...(this.#rclone.url !== null ? { rcUrl: this.#rclone.url } : {}),
      },
      vaults,
      ...(directTargets.length > 0 ? { directTargets } : {}),
      ...(machineBackups.length > 0 ? { machineBackups } : {}),
      issues,
    };
    this.#statusCache = { at: Date.now(), status };
    return status;
  }

  /**
   * The daily UPLOAD allowance — deliberately separate from `account`, which is total storage.
   *
   * Both are synchronous and side-effect-free, and `status()` is cached for a second, so this is
   * cheap enough to compute on every call rather than tracked separately and risk disagreeing.
   */
  #uploadStatus(): UploadQuotaStatus {
    const fraction = this.#ceilingFraction();
    const budget = this.#uploads.budget(fraction);
    const account = this.#session.account();
    // A figure whose refresh has been failing is no longer the account's own — `scramble-cli info`
    // fails for ordinary reasons, and the snapshot deliberately survives one, carrying its original
    // `observedAt`. Past `ACCOUNT_FIGURE_MAX_AGE_MS` it degrades to `device-estimate`, which is what
    // it has become: a lower bound. That is not cosmetic — it is what makes a machine backup refuse
    // to start rather than pace 68 GB against a number from hours ago.
    const server = accountFigureIsFresh(account, Date.now()) ? account?.upload : undefined;
    // Deliberately NOT `budget.usedBytes`: since the ledger folds the account figure in via `max`,
    // that field is now the *charged* total, and reporting it as this machine's share would
    // attribute every other device's traffic to this one. `usedLast24h()` is the buckets alone.
    const thisDeviceBytes = this.#uploads.usedLast24h();

    // The server's own count wins whenever we have it. The ledger stops being the answer and
    // becomes two narrower things: what THIS device contributed (the only attribution the server
    // cannot give), and the fallback while `info` is stale or unreachable.
    const serverUsed = server === undefined ? undefined : server.usedBytes;
    if (server === undefined || serverUsed === undefined) {
      return {
        ...budget,
        source: 'device-estimate',
        thisDeviceBytes,
        nextResetAt: this.#uploads.nextResetAt(),
      };
    }

    const capBytes = server.capBytes ?? budget.capBytes;
    const budgetBytes = Math.floor(capBytes * fraction);
    // `budget.usedBytes` — the max of the two — not `serverUsed` alone. They differ exactly when
    // the ledger knows about bytes the server has not counted yet, and showing the smaller number
    // would advertise headroom the planner (correctly) refuses to spend.
    const used = Math.max(serverUsed, budget.usedBytes);
    return {
      capBytes,
      ceilingFraction: fraction,
      budgetBytes,
      usedBytes: used,
      reservedBytes: budget.reservedBytes,
      remainingBytes: Math.max(0, budgetBytes - used - budget.reservedBytes),
      source: 'account',
      thisDeviceBytes,
      nextResetAt: server.resetAt ?? this.#uploads.nextResetAt(),
    };
  }

  /**
   * Whether `#uploadStatus().nextResetAt` is the server's own figure right now.
   *
   * It falls back to the ledger's rolling estimate when `scramble-cli info` printed no parseable
   * `Reset in:` line, and that estimate can be hours off. Everything in the machine-backup brake
   * that reads the reset time against the clock (the burst window, a window roll) asks this first.
   */
  #resetTimeIsAccounts(): boolean {
    const account = this.#session.account();
    return accountFigureIsFresh(account, Date.now()) && account?.upload?.resetAt !== undefined;
  }

  async #pairStatus(vault: Vault, pair: FolderPair): Promise<FolderPairStatus> {
    const vaultId = vault.id;
    const job = this.#engine.jobFor(pair.id);
    const last = this.#engine.lastResult(pair.id);
    let needsResync = false;
    try {
      needsResync = await this.#engine.needsResync(vaultId, pair);
    } catch {
      /* the state dir is unreadable; report "no baseline" rather than failing the whole status */
      needsResync = pair.mode === 'sync';
    }
    const nextRunAt = this.#scheduler.dueAt(pair.id);
    return {
      pairId: pair.id,
      localPath: pair.localPath,
      remoteSubpath: pair.remoteSubpath,
      mode: pair.mode,
      enabled: pair.enabled,
      ...(pair.uploadPriority !== undefined ? { uploadPriority: pair.uploadPriority } : {}),
      ...(this.#holds.isStaged(pair.id) ? { staged: true } : {}),
      ...(job !== undefined
        ? { progress: this.#progressWithSource(job.progress, pair.localPath) }
        : {}),
      ...(last !== undefined
        ? {
            lastSync: {
              at: last.finishedAt,
              ok: last.ok,
              summary: last.message,
              ...(last.phase === 'cancelled' || last.failure === 'cancelled' ? { cancelled: true } : {}),
            },
          }
        : {}),
      conflictCount: this.#conflicts.count(vaultId, pair.id),
      needsResync,
      ...(() => {
        const hold = this.#holdFor(vault, pair, needsResync);
        return hold !== undefined ? { hold } : {};
      })(),
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
    };
  }

  /**
   * How big each pair's LOCAL folder is, keyed by its local path — the denominator for "how much of
   * this folder is on the far end", which nothing else in the pipeline can answer (every rclone
   * figure is per-run and excludes what is already stored; see `SyncProgress.sourceTotalBytes`).
   *
   * Keyed by path rather than pair id so two pairs pointing at one folder share the measurement,
   * and measured **off the hot path**: `#noteSourceSize` fires and forgets, so a slow or unreadable
   * mount delays nothing — the reading is simply absent until it lands, and the GUI renders it as
   * unknown rather than as zero.
   */
  readonly #sourceSizes = new Map<string, { bytes: number; complete: boolean; at: number }>();

  /** Remeasured no more often than this per folder — a walk is cheap but not free. */
  static readonly #SOURCE_SIZE_TTL_MS = 5 * 60_000;

  /**
   * Per running job: rclone's `totalBytes` and how many consecutive frames it has held that value.
   *
   * **`totalBytes` GROWS while rclone is still walking the tree** — it is not the run's workload
   * until discovery finishes. Measured live on one run: 96.5 GB → 123.3 GB before settling. That
   * matters because the overall "% cloned" reading is `sourceTotal - remaining`, so a remaining that
   * is still climbing makes the folder look far more complete than it is — 32 % against a true 13 %,
   * sinking as rclone finds more work. Subtler than a wrong constant and harder to disbelieve,
   * because every individual frame looks reasonable.
   *
   * There is no clean "listing done" flag in the stats to use instead: `checks`/`totalChecks` are
   * both 0 at the start, so `checks >= totalChecks` is true before anything has been examined. What
   * IS reliable is that the figure only ever rises and then stops, so stability across several
   * frames is the signal. Until then the reading is withheld entirely rather than shown wrong.
   */
  readonly #runTotals = new Map<string, { total: number; stableTicks: number }>();

  /**
   * Frames `totalBytes` must repeat before the derived reading is trusted. Stats arrive every
   * {@link coreSync.DEFAULT_STATS_INTERVAL_MS} (500 ms), so this is ~3 s of a stationary figure —
   * long enough that a pause between two directory listings does not read as "finished", short
   * enough that the bar appears while the run is still obviously running.
   */
  static readonly #TOTAL_STABLE_TICKS = 6;

  /** Fold one frame into {@link #runTotals}. Returns nothing; read the verdict with {@link #totalSettled}. */
  #noteRunTotal(jobId: string, totalBytes: number | undefined): void {
    if (totalBytes === undefined || totalBytes <= 0) return;
    const seen = this.#runTotals.get(jobId);
    if (seen === undefined || seen.total !== totalBytes) {
      this.#runTotals.set(jobId, { total: totalBytes, stableTicks: 0 });
      return;
    }
    seen.stableTicks += 1;
  }

  /** Has this job's workload stopped growing, i.e. is `totalBytes` finally the whole job? */
  #totalSettled(jobId: string): boolean {
    const seen = this.#runTotals.get(jobId);
    return seen !== undefined && seen.stableTicks >= Daemon.#TOTAL_STABLE_TICKS;
  }

  /**
   * Kick off a measurement for `localPath` if the cached one is missing or stale. Deliberately not
   * awaited by any caller: this must never sit between a user pressing "Sync now" and rclone
   * starting.
   */
  #noteSourceSize(localPath: string): void {
    const cached = this.#sourceSizes.get(localPath);
    if (cached !== undefined && Date.now() - cached.at < Daemon.#SOURCE_SIZE_TTL_MS) return;
    void coreSync.folderSize(localPath)
      .then((size) => {
        if (size === undefined) return; // unreadable — keep whatever we had, never store a zero
        this.#sourceSizes.set(localPath, {
          bytes: size.bytes,
          complete: size.complete,
          at: Date.now(),
        });
        this.#statusDirty();
      })
      .catch(() => {
        // A folder-size probe failing must never disturb the sync it is describing.
      });
  }

  /**
   * The local folder behind a running job, looked up across BOTH models.
   *
   * A direct pair's progress reuses `vaultId` to carry its target id (documented at the reuse site),
   * so an id that is not a vault is tried as a direct target before giving up. Returns `''` when
   * neither knows it — a pair removed mid-run — which simply measures nothing.
   */
  #localPathFor(vaultId: string, pairId: string): string {
    // `require()` throws for an unknown id, which for a direct pair is the NORMAL path here (its
    // progress carries a target id in `vaultId`), so this is a lookup, not an error condition.
    try {
      const vaultPair = this.#vaults.require(vaultId).folders.find((p) => p.id === pairId);
      if (vaultPair !== undefined) return vaultPair.localPath;
    } catch {
      // not a vault — fall through to the direct targets
    }
    try {
      return this.#directTargets.listFolders(vaultId).find((p) => p.id === pairId)?.localPath ?? '';
    } catch {
      return '';
    }
  }

  /**
   * `mapProgress`, plus the source total — but ONLY once both halves of the derivation are
   * trustworthy: the folder has been measured, AND rclone has stopped discovering work (see
   * {@link #runTotals}). Either missing means the client shows no overall reading at all, which is
   * the intended outcome; a plausible wrong percentage is worse than an absent one.
   */
  #progressWithSource(
    progress: coreSync.SyncProgressSnapshot,
    localPath: string | undefined,
  ): ReturnType<typeof mapProgress> {
    const mapped = mapProgress(progress);
    const size = localPath !== undefined ? this.#sourceSizes.get(localPath) : undefined;
    if (size === undefined) return mapped;

    // **Fail closed: publish only when the workload is known to be final.** An earlier version
    // listed the phases to withhold FOR (`transferring`/`checking`) and so silently let every phase
    // it forgot straight through — `starting` and `finalising` exist in the CORE enum and collapse
    // into `checking`/`transferring` only on the wire (`mapPhase`), so a run reported the reading
    // during `starting`, which is the least settled moment there is. Enumerating the safe cases
    // instead means a phase added later withholds by default rather than leaking a wrong number.
    //
    //  - discovery has settled  → `totalBytes` is the whole job, so the derivation holds
    //  - the run finished       → nothing left to send, which is the true answer
    const publishable = this.#totalSettled(progress.jobId) || progress.phase === 'done';
    if (!publishable) return mapped;
    return { ...mapped, sourceTotalBytes: size.bytes, sourceTotalComplete: size.complete };
  }

  /**
   * Status for one direct-target folder pair. Simpler than {@link #pairStatus}: no hold, no conflict
   * count, no `needsResync` — a direct pair has no quota to be held against and today never exposes
   * whether its baseline needs rebuilding (a client learns that from a failed `direct.sync.now`
   * result). It does carry `mode` and `nextRunAt`, exactly like a vault pair, now that a direct pair
   * may be two-way and is scheduled the same way.
   */
  async #directPairStatus(
    targetId: string,
    pair: DirectFolderPair,
  ): Promise<DirectFolderPairStatus> {
    const job = this.#directEngine.jobFor(pair.id);
    let localLastModified: string | undefined;
    try {
      // **Timed out, not merely try/caught.** A path that does not exist fails fast, but a mount
      // that is present-yet-unresponsive (a mapped NAS share whose host dropped off the network)
      // blocks in the OS redirector for tens of seconds. `status()` is rebuilt on nearly every
      // daemon event and unconditionally every 30 s, and these run one after another — so one
      // flaky mount would stall every polling client, and pile hung calls onto libuv's small
      // shared threadpool, which settings writes and log rotation also use.
      //
      // A missed timestamp costs one cosmetic "changed …" line. Blocking the status pipeline costs
      // the whole GUI, so the timeout wins.
      const info = await withTimeout(stat(pair.localPath), LOCAL_STAT_TIMEOUT_MS);
      localLastModified = info?.mtime.toISOString();
    } catch {
      // Missing/unmounted folder — leave it unset rather than failing the whole status call.
    }
    const nextRunAt = this.#directScheduler.dueAt(pair.id);
    const eventState = this.#eventSync.state(pair.id);
    return {
      pairId: pair.id,
      targetId,
      localPath: pair.localPath,
      remoteSubpath: pair.remoteSubpath,
      mode: pair.mode,
      enabled: pair.enabled,
      excludes: pair.excludes,
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
      ...(job !== undefined
        ? { progress: this.#progressWithSource(job.progress, pair.localPath) }
        : {}),
      ...(pair.lastResult !== undefined
        ? {
            lastSync: {
              at: pair.lastResult.at,
              ok: pair.lastResult.ok,
              summary: pair.lastResult.message,
              ...(pair.lastResult.cancelled === true ? { cancelled: true } : {}),
            },
          }
        : {}),
      ...(localLastModified !== undefined ? { localLastModified } : {}),
      ...(pair.events !== undefined ? { events: coreDirectEvents.redactDirectPairEvents(pair.events) } : {}),
      ...(eventState !== undefined ? { eventState } : {}),
    };
  }

  /**
   * True for a "needs a decision" refusal that no longer holds: its recheck time has passed, the
   * user never answered or declined it, it is not a standing `daily` arrangement, and the plan it
   * measured fits today's headroom. Anything else (a waiting hold, an acknowledged one, a plan that
   * still does not fit, or no plan to judge) is left alone.
   */
  #isStaleRefusal(pairId: string, held: coreSync.StoredHold): boolean {
    if (held.until !== undefined || held.acknowledgedAt !== undefined) return false;
    if (held.recheckAt === undefined || Date.now() < held.recheckAt) return false;
    if (this.#holds.isStaged(pairId) || held.plan === undefined) return false;
    return this.#uploads.headroom(held.plan.bytes, this.#ceilingFraction()).kind === 'available';
  }

  /**
   * Why this pair will not make progress unaided — or `undefined`, the normal case.
   *
   * **The precedence is load-bearing.** A pair can carry a stale `parked` flag from an older,
   * unrelated failure while now being held on a decision; rendering "stopped retrying" over
   * "waiting on you" sends the user to entirely the wrong remedy. The stored hold is the most
   * specific fact, so it wins.
   */
  #holdFor(vault: Vault, pair: FolderPair, needsResync: boolean): PairHold | undefined {
    let held = this.#holds.get(pair.id);
    if (held !== undefined && this.#isStaleRefusal(pair.id, held)) {
      // A refusal ("this does not fit today") whose window has since reopened and whose measured
      // plan now fits is a question nobody needs to answer. Found live 2026-12-01: a manual-only
      // pair held since 11-21 over 1,993 bytes showed "Waiting on you" for nine days, because the
      // only thing that re-estimates it is the scheduler and a manual-only pair is never ticked.
      void this.#holds
        .clearHold(pair.id)
        .then(() => {
          this.#scheduler.clearAwaitingDecision(pair.id);
          this.#statusDirty();
        })
        .catch((err: unknown) =>
          this.#log.warn('could not clear a stale quota hold', { error: describe(err) }),
        );
      held = undefined;
    }
    if (held !== undefined) {
      if (held.until !== undefined) {
        return {
          kind: 'waiting-for-quota',
          until: held.until,
          cause: held.cause ?? 'cap-reached',
          ...(held.plan !== undefined ? { plan: mapPlan(held.plan) } : {}),
          ...(this.#holds.isStaged(pair.id) ? { staged: true } : {}),
        };
      }
      return {
        kind: 'needs-decision',
        since: held.since,
        message: held.message,
        ...(held.plan !== undefined ? { plan: mapPlan(held.plan) } : {}),
        choices: this.#choicesFor(vault, pair, held),
        ...(held.acknowledgedAt !== undefined ? { acknowledgedAt: held.acknowledgedAt } : {}),
        ...(held.recheckAt !== undefined ? { recheckAt: held.recheckAt } : {}),
        ...(this.#holds.isStaged(pair.id) ? { staged: true } : {}),
      };
    }
    const pausedUntil = this.#scheduler.quotaPausedUntil(pair.id);
    if (pausedUntil !== undefined) {
      return { kind: 'waiting-for-quota', until: pausedUntil, cause: 'cap-reached' };
    }
    if (this.#scheduler.isParked(pair.id)) return { kind: 'parked', needsResync };
    return undefined;
  }

  /**
   * Fold a finished job's transferred bytes into the rolling upload ledger.
   *
   * **Every byte a job moved is counted as an upload, in both modes.** For `backup` that is exactly
   * right — it is one-way local→remote. For `sync` (bisync) it over-counts, because a download is
   * charged as if it were an upload. That is deliberate: the alternative is splitting the direction
   * out of rclone's per-object log lines, and until that is built and *verified*, the choice is
   * between over-counting (we ask the user about a large sync we could have run) and under-counting
   * (we start a sync that cannot finish and burn the day's quota discovering it). The whole point
   * of the ledger is to be a conservative lower bound on headroom, so it rounds this way.
   *
   * Counted even when the job failed: bytes that reached the cloud before a 403 still spent quota.
   */
  /**
   * Turn a finished job into (or out of) a persisted hold.
   *
   * Persisted rather than kept in memory because rediscovering a refusal costs a full two-sided
   * `--dry-run` listing over the single-core bridge (ADR-0011) — minutes on a large folder, to
   * re-derive an answer we already had and to ask the user a question they already answered.
   */
  async #recordHold(result: coreSync.SyncJobResult): Promise<void> {
    try {
      if (result.ok) {
        if (result.budgetReached === true) {
          // A staged slice that stopped at its cutoff. `ok` is true and the phase is `done`, so
          // without this the pair would read as finished and `clear()` would tear down the staging
          // with most of the folder still on disk. It is a wait, not a completion: record when the
          // allowance reopens, and carry the *fresh* measurement so the row's remaining-days figure
          // counts down instead of repeating the number from the day staging was agreed.
          const until = this.#uploads.nextResetAt();
          await this.#holds.setWaiting(
            result.pairId,
            result.vaultId,
            result.kind,
            until,
            'budget-spent',
            result.plan,
          );
          this.#scheduler.pauseUntil(result.pairId, until);
          return;
        }
        // Genuinely finished — `clear()`, which drops the staging too. The folder fits now.
        await this.#holds.clear(result.pairId);
        return;
      }
      if (result.failure === 'quota-plan-required') {
        const recheckAt = this.#uploads.nextResetAt();
        this.#scheduler.markAwaitingDecision(result.pairId, recheckAt);
        await this.#holds.set({
          vaultId: result.vaultId,
          pairId: result.pairId,
          // The kind that was REFUSED, not the pair's current mode — flipping the mode while a hold
          // is open must not smuggle a bisync into the staged path.
          kind: result.kind,
          since: result.finishedAt,
          message: result.message,
          ...(result.plan !== undefined ? { plan: result.plan } : {}),
          recheckAt,
        });
        return;
      }
      if (result.failure === 'quota-exceeded') {
        const until = this.#uploads.nextResetAt();
        await this.#holds.setWaiting(result.pairId, result.vaultId, result.kind, until, 'cap-reached');
      }
    } catch (err) {
      // Bookkeeping must never take down a job's completion path.
      this.#log.warn('could not persist the quota hold', { error: describe(err) });
    }
  }

  #recordUploads(result: coreSync.SyncJobResult): void {
    const bytes = result.progress.transferredBytes;
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.#uploads.record(bytes);
    void this.#uploads
      .flush()
      .catch((err: unknown) =>
        this.#log.warn('could not persist the upload ledger', { error: describe(err) }),
      );
  }

  #health(loggedIn: boolean, condition: coreTransport.BridgeCondition, issues: string[]): DaemonHealth {
    if (!this.#ready) return 'starting';
    if (!loggedIn || condition === 'logged-out') return 'logged-out';
    if (issues.length > 0) return 'degraded';
    return 'ready';
  }

  async login(email: string, password: string): Promise<{ needsVerification: boolean }> {
    const result = await this.#session.login(email, password);
    if (!result.needsVerification) await this.#afterLogin();
    return result;
  }

  async loginVerify(code: string): Promise<void> {
    await this.#session.verify(code);
    await this.#afterLogin();
  }

  async #afterLogin(): Promise<void> {
    this.#activity.add({ level: 'info', message: 'Logged in to Scramble Cloud' });
    // The bridge refuses to start at all without a session (verified), so a login is exactly when
    // it becomes startable — and when a previously logged-out bridge must be replaced.
    try {
      await this.#bridge.restart();
      await this.#bridge.waitUntilHealthy(BRIDGE_READY_MS);
      await this.applyRemotes(true);
      // The login also ends any signed-out stretch: pairs whose last failure happened while the
      // bridge reported `logged-out` go back to their ordinary schedule by themselves, instead of
      // sitting on a backoff — or a park — earned by a missing session. Pairs parked for a reason
      // of their own are untouched (see Scheduler.resumeAfterSignedOut).
      this.#scheduler.resumeAfterSignedOut();
    } catch (err) {
      this.#log.warn('bridge did not come up after login', { error: describe(err) });
    }
    this.#statusDirty();
  }

  async logout(): Promise<void> {
    await this.#session.logout();
    await guard(this.#log, 'stop the bridge after logout', () => this.#bridge.stop());
    this.#activity.add({ level: 'info', message: 'Logged out of Scramble Cloud' });
    this.#statusDirty();
  }

  // ── DaemonPorts: vaults ────────────────────────────────────────────────────

  listVaults(): Vault[] {
    return this.#vaults.list();
  }

  async createVault(input: VaultCreateInput): Promise<Vault> {
    const vault = await this.#vaults.create({
      name: input.name,
      ...(input.scrambleRemotePath !== undefined ? { scrambleRemotePath: input.scrambleRemotePath } : {}),
      defaultMode: input.defaultMode,
      ...(input.encryption !== undefined ? { encryption: input.encryption } : {}),
      ...(input.crypt !== undefined ? { crypt: input.crypt } : {}),
      ...(input.passphrase !== undefined ? { passphrase: input.passphrase } : {}),
    });
    this.#activity.add({ level: 'info', vaultId: vault.id, message: `Vault "${vault.name}" created` });
    await this.applyRemotes();
    return vault;
  }

  async updateVault(vaultId: string, patch: VaultPatch): Promise<Vault> {
    const vault = await this.#vaults.update(vaultId, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.defaultMode !== undefined ? { defaultMode: patch.defaultMode } : {}),
      ...(patch.scheduleIntervalSeconds !== undefined
        ? { scheduleIntervalSeconds: patch.scheduleIntervalSeconds }
        : {}),
    });
    this.#statusDirty();
    return vault;
  }

  async deleteVault(vaultId: string, deleteRemote: boolean): Promise<void> {
    const vault = this.#vaults.require(vaultId);
    this.#engine.cancelVault(vaultId);
    for (const pair of vault.folders) this.#progress.forget(pair.id);
    await this.#vaults.remove(vaultId, { deleteRemote });
    await this.#conflicts.clearPair(vaultId);
    await rm(vaultStateDir(vaultId, this.#paths.root), { recursive: true, force: true }).catch(
      (err: unknown) => this.#log.warn('could not remove the vault state dir', { error: describe(err) }),
    );
    this.#activity.add({
      level: 'info',
      message: `Vault "${vault.name}" removed${deleteRemote ? ' (remote data deleted)' : ''}`,
    });
    await this.applyRemotes();
  }

  async unlockVault(vaultId: string, passphrase: string): Promise<VaultUiState> {
    const state = await this.#vaults.unlock(vaultId, passphrase);
    await this.applyRemotes();
    return mapVaultState(state);
  }

  async lockVault(vaultId: string): Promise<VaultUiState> {
    // Cancel first: a job whose vault is locked mid-run would keep using a key the user has just
    // asked the daemon to forget.
    this.#engine.cancelVault(vaultId);
    const state = await this.#vaults.lock(vaultId);
    await this.applyRemotes();
    return mapVaultState(state);
  }

  // ── DaemonPorts: folder pairs ──────────────────────────────────────────────

  async addFolder(input: FolderAddInput): Promise<FolderPair> {
    const pair = await this.#vaults.addFolder({
      vaultId: input.vaultId,
      localPath: input.localPath,
      ...(input.remoteSubpath !== undefined ? { remoteSubpath: input.remoteSubpath } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.excludes !== undefined ? { excludes: input.excludes } : {}),
      ...(input.uploadPriority !== undefined ? { uploadPriority: input.uploadPriority } : {}),
    });
    this.#activity.add({
      level: 'info',
      vaultId: input.vaultId,
      pairId: pair.id,
      message: `Folder added: ${pair.localPath} (${pair.mode})`,
    });
    this.#statusDirty();
    return pair;
  }

  async updateFolder(vaultId: string, pairId: string, patch: FolderPatch): Promise<FolderPair> {
    const before = this.#vaults.require(vaultId).folders.find((p) => p.id === pairId);
    const pair = await this.#vaults.updateFolder(vaultId, pairId, {
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.excludes !== undefined ? { excludes: patch.excludes } : {}),
      ...(patch.remoteSubpath !== undefined ? { remoteSubpath: patch.remoteSubpath } : {}),
      ...(patch.uploadPriority !== undefined ? { uploadPriority: patch.uploadPriority } : {}),
    });
    // Moving where a two-way pair lands in the vault (`remoteSubpath`), or switching its sync
    // direction (`mode`), invalidates the bisync baseline: it describes a different Path2. Reusing
    // it makes every subsequent run abort as "retryable without --resync" forever while the GUI/CLI
    // keep saying "just retry", so the folder silently stops syncing. Drop the baseline — exactly as
    // `removeFolder` does — so the engine's resync gate forces an explicit user resync.
    if (baselineInvalidatedBy(before, pair)) {
      this.#engine.cancel(pairId);
      this.#scheduler.reset(pairId);
      await this.#engine.dropBaseline(vaultId, pairId).catch((err: unknown) =>
        this.#log.warn('could not drop the bisync baseline after a folder change', {
          vaultId,
          pairId,
          error: describe(err),
        }),
      );
    }
    // Any edit that changes *what would transfer* invalidates a standing quota hold, because the
    // hold quotes byte counts that are now wrong. Excludes matter most: "exclude part of it" is the
    // primary remedy the dialog itself recommends, and without this the pair stays held forever
    // with a plan describing files the user just removed from it.
    if (baselineInvalidatedBy(before, pair) || !sameExcludes(before?.excludes, pair.excludes)) {
      this.#scheduler.reset(pairId);
      // `clearHold`, not `clear`: the stale *question* goes, the user's standing answer stays. They
      // said "send it over several days" and then trimmed the folder — that makes the arrangement
      // shorter, not cancelled. If the trim was enough, the next slice finishes it and `#recordHold`
      // tears the staging down on its own.
      await this.#holds.clearHold(pairId);
    }
    this.#statusDirty();
    return pair;
  }

  async removeFolder(vaultId: string, pairId: string): Promise<void> {
    this.#engine.cancel(pairId);
    await this.#vaults.removeFolder(vaultId, pairId);
    await this.#conflicts.clearPair(vaultId, pairId);
    this.#progress.forget(pairId);
    this.#scheduler.reset(pairId);
    // A hold belongs to a pair; without this, re-adding the same folder later inherits a stranger's
    // refusal and its stale byte counts.
    await this.#holds.clear(pairId);
    // The bisync baseline goes with the pair: keeping it would silently re-use a stale listing if
    // the same local folder is added again later.
    await rm(pairStateDir(vaultId, pairId, this.#paths.root), { recursive: true, force: true }).catch(
      (err: unknown) => this.#log.warn('could not remove the pair state dir', { error: describe(err) }),
    );
    this.#activity.add({ level: 'info', vaultId, pairId, message: 'Folder removed' });
    this.#statusDirty();
  }

  // ── DaemonPorts: sync ──────────────────────────────────────────────────────

  async syncNow(vaultId: string, pairId?: string): Promise<string[]> {
    const vault = this.#vaults.require(vaultId);
    this.#assertSyncable(vaultId);
    const pairs = this.#pairsFor(vault.folders, pairId).filter((pair) => pair.enabled);
    const jobIds: string[] = [];
    for (const pair of pairs) {
      this.#scheduler.reset(pair.id);
      // Pressing "Sync now" is the user asking again, so drop any standing hold and let the gate
      // re-measure. If it still does not fit, `job.finished` writes a fresh hold with current
      // numbers — which is exactly what makes the dialog show today's figures, not last week's.
      //
      // `clearHold` keeps a standing daily arrangement: "Sync now" is a nudge, not a cancellation,
      // and the run below is sized by `#stagedLaunchFor` so the nudge still respects the day's cap.
      await this.#holds.clearHold(pair.id);
      const launch = this.#stagedLaunchFor(pair);
      if (launch.kind === 'skip') {
        // Staged, and today's allowance is already spent. Say so rather than starting a run that
        // would be refused — and record it durably, because a human is at the screen right now.
        const until = launch.until ?? this.#uploads.nextResetAt();
        this.#scheduler.pauseUntil(pair.id, until);
        await this.#holds.setWaiting(pair.id, vaultId, 'backup', until, 'budget-spent');
        this.#statusDirty();
        continue;
      }
      const promise = this.#engine.run({
        vaultId,
        pair,
        trigger: 'manual',
        ...(launch.kind === 'capped' ? { budgetBytes: launch.budgetBytes } : {}),
      });
      const job = this.#engine.jobFor(pair.id);
      if (job === undefined) {
        // The engine refused before queueing anything — surface why (it rejects immediately).
        await promise;
        continue;
      }
      promise.catch((err: unknown) => this.#log.warn('sync job failed', { error: describe(err) }));
      jobIds.push(job.jobId);
    }
    return jobIds;
  }

  async cancelSync(vaultId: string, pairId?: string): Promise<string[]> {
    this.#vaults.require(vaultId);
    if (pairId === undefined) return this.#engine.cancelVault(vaultId);
    this.#pairsFor(this.#vaults.require(vaultId).folders, pairId);
    return this.#engine.cancel(pairId);
  }

  async resync(vaultId: string, pairId: string): Promise<string> {
    const vault = this.#vaults.require(vaultId);
    this.#assertSyncable(vaultId);
    const pair = this.#pairsFor(vault.folders, pairId)[0];
    if (pair === undefined) throw new ControlError('not_found', 'no such folder pair in that vault');
    this.#scheduler.reset(pairId);
    // An explicit resync is the user overriding whatever we were holding for; the gate will
    // re-measure and re-hold if it still does not fit.
    await this.#holds.clear(pairId);
    const promise = this.#engine.resync({ vaultId, pair, trigger: 'manual' });
    const job = this.#engine.jobFor(pairId);
    if (job === undefined) {
      await promise;
      throw new ControlError('internal', 'the resync did not start');
    }
    promise.catch((err: unknown) => this.#log.warn('resync failed', { error: describe(err) }));
    this.#activity.add({ level: 'warn', vaultId, pairId, message: 'Resync requested (baseline rebuild)' });
    return job.jobId;
  }

  /**
   * Which answers this pair may actually be offered for this hold.
   *
   * **This one method is the whole "the daemon enforces, the GUI presents" rule.** `decideQuotaPlan`
   * re-runs it before acting, so the list a client renders and the list the daemon honours are the
   * same computation — a CLI that hard-codes `--choice daily` against a two-way pair is refused
   * rather than obeyed, and the two can never drift apart as the code changes.
   *
   * Never returns an empty array: there is always something to say, even if it is only "not now".
   */
  #choicesFor(vault: Vault, pair: FolderPair, held: coreSync.StoredHold): QuotaChoice[] {
    const choices: QuotaChoice[] = [];

    // `wait` is only honest when something will actually pick the pair up again. The scheduler
    // DELETES the state of a manual-only or disabled pair on every pass, so a timed pause on one is
    // silently discarded — offering "start it at 04:20" there would promise something nothing does.
    const interval = vault.schedule?.intervalSeconds ?? this.#settings.global().defaults.syncIntervalSeconds;
    const unattended = pair.enabled && this.#settings.device().autoSyncEnabled && interval > 0;
    if (held.plan?.retryAt !== undefined && unattended) {
      choices.push('wait');
    }

    // Staging. Gated on BOTH the refused kind and the pair's current mode: `--max-transfer` on a
    // bisync was verified to destroy the baseline and demand a resync, so a pair flipped to two-way
    // while a backup hold was open must lose the option rather than carry it across.
    if (held.kind === 'backup' && pair.mode === 'backup' && pair.enabled) {
      // Both arms need something worth sending today; below the floor a capped run pays for a full
      // listing over the single-core bridge to move almost nothing. See `MIN_STAGED_RUN_BYTES`.
      if (this.#todaysSlice().kind === 'capped') choices.push('today-only');
      // `daily` additionally needs something to start tomorrow's slice unattended — otherwise the
      // standing arrangement is one the app has no way of keeping.
      if (unattended) choices.push('daily');
    }

    choices.push('dismiss');
    return choices;
  }

  /**
   * Whether this pair's next run is whole, capped at today's remaining allowance, or skipped.
   *
   * The daemon side of `Scheduler`'s `stagedBudgetFor` port, and also what `sync.decide` uses to
   * size the run it starts immediately — one function, so what is offered, what is scheduled and
   * what is actually spawned cannot disagree.
   */
  #stagedLaunchFor(pair: FolderPair): coreSync.StagedLaunch {
    if (!this.#holds.isStaged(pair.id)) return { kind: 'uncapped' };
    if (pair.mode !== 'backup') {
      // Only reachable if the pair was flipped to two-way while staged. Tear the arrangement down
      // rather than carrying it: a capped bisync is the one thing `--max-transfer` must never see.
      this.#holds.clearStaged(pair.id);
      return { kind: 'uncapped' };
    }
    const launch = this.#todaysSlice(pair.id);
    if (launch.kind === 'skip') {
      // Persisted, not merely paused in memory. `Scheduler.pauseUntil` alone left `QuotaHoldStore`
      // holding *yesterday's* record, and `#holdFor` prefers the stored hold over the scheduler's
      // pause — so the row went on saying "continues at 04:00" about a 04:00 that had already been
      // and gone, for as many days as the allowance stayed below the floor.
      const vaultId = this.#vaultIdOf(pair.id);
      // Skipped rather than written with a placeholder: `readHold` rejects an empty `vaultId`, so a
      // placeholder would be silently discarded on the next load — a record that looks written and
      // is not is worse than no record.
      if (vaultId !== undefined) {
        void this.#holds
          .setWaiting(pair.id, vaultId, 'backup', launch.until, 'budget-spent')
          .catch((err: unknown) =>
            this.#log.warn('could not persist the staged wait', { error: describe(err) }),
          );
      }
    }
    return launch;
  }

  /** The vault a pair belongs to, for the bookkeeping paths that only have a pair id. */
  #vaultIdOf(pairId: string): string | undefined {
    for (const vault of this.#vaults.list()) {
      if (vault.folders.some((p) => p.id === pairId)) return vault.id;
    }
    return undefined;
  }

  /**
   * How big a capped run may be right now — independent of whether any pair is staged.
   *
   * Split out from {@link #stagedLaunchFor} because two callers ask the *budget* question about a
   * pair that is **not** staged: `#choicesFor`, deciding whether "just today's worth" is worth
   * offering, and the `today-only` arm, which is a one-off. Folding them together answered
   * `uncapped` for every unstaged pair and quietly withheld the button it was meant to authorise.
   *
   * @param reserveFor when the answer is about to become a real run's `--max-transfer`, the pair id
   * to claim the bytes for. **Omitting it is only correct for a read-only question.**
   *
   * Without the claim, two staged folders decided in the same tick were each handed the *whole*
   * remaining allowance as their own cap and together spent twice it — the exact defect
   * `UploadLedger`'s reservations exist to prevent, reintroduced on the capped path because the cap
   * is baked into argv at launch time while `#checkQuota`'s own `reserve()` only fires later, during
   * the pre-flight. By then it is far too late to shrink a cap that has already been committed.
   */
  #todaysSlice(
    reserveFor?: string,
  ): { kind: 'capped'; budgetBytes: number } | { kind: 'skip'; until: number } {
    const budget = this.#uploads.budget(this.#ceilingFraction());
    if (budget.remainingBytes < MIN_STAGED_RUN_BYTES) {
      // Never expressed as a tiny `--max-transfer`: `buildBackupArgs` throws on a non-positive
      // budget, that settles as `precondition`, and `precondition` is an ordinary failure — so a
      // staged pair would back off and park itself after eight days of doing exactly as asked.
      if (reserveFor !== undefined) this.#uploads.release(reserveFor);
      return { kind: 'skip', until: this.#uploads.nextResetAt() };
    }
    if (reserveFor !== undefined) {
      // Keyed by pair id, so re-deciding the same pair replaces rather than doubles. `#checkQuota`
      // later replaces this with the *measured* figure, which can only be smaller. A reservation
      // that leaks (the engine throws before enqueueing, so nothing settles) errs towards believing
      // there is LESS headroom than there is — the conservative direction — and is in-memory only.
      this.#uploads.reserve(reserveFor, budget.remainingBytes);
    }
    return { kind: 'capped', budgetBytes: budget.remainingBytes };
  }

  /**
   * Start one staged slice now, or record why it cannot start yet.
   *
   * Shared by the `today-only` and `daily` arms of {@link decideQuotaPlan} so a user who says yes at
   * 23:55, with the allowance already spent, gets "it starts at 04:00" rather than a job that fails.
   */
  async #startStagedSlice(
    vaultId: string,
    pair: FolderPair,
    kind: coreSync.SyncJobKind,
  ): Promise<{ accepted: true; jobId?: string; resumesAt?: number }> {
    // Claims the bytes before returning, so a second decision landing a moment later is sized
    // against what is really left rather than against what was left before this one.
    const launch = this.#todaysSlice(pair.id);
    if (launch.kind === 'skip') {
      this.#scheduler.pauseUntil(pair.id, launch.until);
      await this.#holds.setWaiting(pair.id, vaultId, kind, launch.until, 'budget-spent');
      this.#statusDirty();
      return { accepted: true, resumesAt: launch.until };
    }

    const promise = this.#engine.run({
      vaultId,
      pair,
      trigger: 'manual',
      budgetBytes: launch.budgetBytes,
    });
    const job = this.#engine.jobFor(pair.id);
    if (job === undefined) {
      // The engine refused before queueing — surface the real reason instead of a bare "internal".
      const result = await promise;
      throw new ControlError('internal', result.message);
    }
    promise.catch((err: unknown) =>
      this.#log.warn('staged sync failed', { error: describe(err) }),
    );
    this.#statusDirty();
    return { accepted: true, jobId: job.jobId };
  }

  async decideQuotaPlan(
    vaultId: string,
    pairId: string,
    choice: QuotaChoice,
  ): Promise<{ accepted: true; jobId?: string; resumesAt?: number }> {
    const vault = this.#vaults.require(vaultId);
    const pair = this.#pairsFor(vault.folders, pairId)[0];
    if (pair === undefined) throw new ControlError('not_found', 'no such folder pair in that vault');

    const held = this.#holds.get(pairId);
    if (held === undefined || held.until !== undefined) {
      throw new ControlError(
        'not_found',
        'this folder is not waiting on an upload-allowance decision',
      );
    }
    if (!this.#choicesFor(vault, pair, held).includes(choice)) {
      throw new ControlError('unsupported', `"${choice}" is not available for this folder`);
    }

    switch (choice) {
      case 'wait': {
        const until = held.plan?.retryAt ?? this.#uploads.nextResetAt();
        this.#scheduler.pauseUntil(pairId, until);
        await this.#holds.setWaiting(pairId, vaultId, held.kind, until, 'you-chose-to-wait');
        this.#activity.add({
          level: 'info',
          vaultId,
          pairId,
          message: 'Waiting for the upload allowance — this folder starts on its own',
        });
        this.#statusDirty();
        return { accepted: true, resumesAt: until };
      }
      case 'today-only': {
        // The question is answered, so the hold goes — but `clearHold`, not `clear`: a pair that is
        // already under a standing `daily` arrangement and gets a one-off nudge must not have that
        // arrangement silently revoked.
        await this.#holds.clearHold(pairId);
        this.#scheduler.reset(pairId);
        this.#activity.add({
          level: 'info',
          vaultId,
          pairId,
          message: "Sending as much as today's upload allowance permits",
        });
        return this.#startStagedSlice(vaultId, pair, held.kind);
      }
      case 'daily': {
        // Order matters: `clearHold` first, `setStaged` second. Reversed — or written with `clear`,
        // which drops the staged set too — the standing decision is wiped by the very call that
        // records it, and the pair sends one slice and then asks the same question tomorrow.
        await this.#holds.clearHold(pairId);
        await this.#holds.setStaged(pairId);
        this.#scheduler.reset(pairId);
        this.#activity.add({
          level: 'info',
          vaultId,
          pairId,
          message: 'Sending a slice of this folder every day until it is fully uploaded',
        });
        return this.#startStagedSlice(vaultId, pair, held.kind);
      }
      case 'dismiss': {
        // Deliberately does NOT set `enabled: false`. `enabled` means "I paused this folder" and
        // belongs to the user; a hold is ours. The app must not rewrite the user's own settings to
        // represent an internal state it invented.
        await this.#holds.acknowledge(pairId);
        this.#scheduler.markAwaitingDecision(pairId);
        this.#statusDirty();
        return { accepted: true };
      }
    }
  }

  /** Stop a standing daily arrangement without touching the folder's own settings. */
  async stopStaging(vaultId: string, pairId: string): Promise<void> {
    const vault = this.#vaults.require(vaultId);
    const pair = this.#pairsFor(vault.folders, pairId)[0];
    if (pair === undefined) throw new ControlError('not_found', 'no such folder pair in that vault');
    if (!this.#holds.isStaged(pairId)) return;
    // Awaited, unlike the self-healing `clearStaged` call in `#stagedLaunchFor`: this one answers a
    // human who is being told "ok, stopped". A lost background flush there costs one extra capped
    // run; here it would silently resurrect the arrangement they just cancelled.
    await this.#holds.unstage(pairId);
    // The remaining bytes still do not fit in a day, so the next run will refuse and re-ask — which
    // is exactly right: the user withdrew the answer, so the question comes back.
    this.#scheduler.reset(pairId);
    this.#activity.add({
      level: 'info',
      vaultId,
      pairId,
      message: 'Stopped sending this folder in daily parts',
    });
    this.#statusDirty();
  }

  /**
   * The planning ceiling as a fraction of the daily cap.
   *
   * Clamped rather than trusted: a hand-edited `0` would make every run refuse itself forever, and
   * anything above 1 would put the "never exceed the cap" rule the wrong way round.
   */
  #ceilingFraction(): number {
    const configured = this.#settings.device().quotaCeilingFraction;
    if (typeof configured !== 'number' || !Number.isFinite(configured)) {
      return coreSync.DEFAULT_QUOTA_CEILING_FRACTION;
    }
    return Math.min(1, Math.max(0.05, configured));
  }

  #pairsFor(folders: FolderPair[], pairId: string | undefined): FolderPair[] {
    if (pairId === undefined) return folders;
    const pair = folders.find((candidate) => candidate.id === pairId);
    if (pair === undefined) throw new ControlError('not_found', 'no such folder pair in that vault');
    return [pair];
  }

  /** Refuse to start work that is certain to fail, with the reason the GUI can act on. */
  #assertSyncable(vaultId: string): void {
    const state: VaultState = this.#vaults.state(vaultId);
    if (state === 'ciphertext-only') {
      throw new ControlError('locked', 'this vault has no key on this device — unlock it first');
    }
    if (state === 'locked') throw new ControlError('locked', 'this vault is locked — unlock it first');
    const condition = this.#bridge.condition;
    if (condition === 'logged-out') {
      throw new ControlError('logged_out', 'not logged in to Scramble Cloud');
    }
    // `saturated` is on this list because it is not a fault: the bridge is busy moving the user's
    // data and simply too loaded to answer a health probe (ADR-0011's single core). `status()`
    // already reports it as healthy, so refusing here would reject a manual sync with "the bridge
    // is not running" on a dashboard that says it is.
    if (condition !== 'healthy' && condition !== 'starting' && condition !== 'saturated') {
      throw new ControlError('bridge_down', bridgeUnavailableMessage(condition));
    }
  }

  // ── DaemonPorts: direct sync targets ───────────────────────────────────────

  /**
   * Every direct target WITH its folder pairs and their live status.
   *
   * Deliberately the same shape `status()` embeds — `direct.target.list` promises
   * `DirectTargetStatus[]` on the wire, and returning bare targets here (which an earlier draft did)
   * silently handed every caller an object whose `folders` was `undefined`. A client checking
   * "does this target already sync that folder?" then saw nothing and added a duplicate.
   */
  async listDirectTargets(): Promise<DirectTargetStatus[]> {
    return this.#directTargetStatuses();
  }

  async #directTargetStatuses(): Promise<DirectTargetStatus[]> {
    const out: DirectTargetStatus[] = [];
    for (const target of this.#directTargets.list()) {
      const folders: DirectFolderPairStatus[] = [];
      for (const pair of this.#directTargets.listFolders(target.id)) {
        folders.push(await this.#directPairStatus(target.id, pair));
      }
      out.push({ ...target, folders });
    }
    return out;
  }

  async createDirectTarget(input: DirectTargetCreateInput): Promise<DirectTarget> {
    // Reject an unusable host BEFORE creating anything, so a failed pin never leaves a half-made
    // target behind — and before the value could reach `ssh-keyscan`'s argument list.
    assertScannableHost(input.host);
    const target = await this.#directTargets.createTarget({
      displayName: input.displayName,
      host: input.host,
      sshUser: input.sshUser,
      ...(input.port !== undefined ? { port: input.port } : {}),
      sshKeyPath: input.sshKeyPath,
      ...(input.knownHostsFile !== undefined ? { knownHostsFile: input.knownHostsFile } : {}),
      ...(input.defaultRemoteBasePath !== undefined
        ? { defaultRemoteBasePath: input.defaultRemoteBasePath }
        : {}),
      ...(input.transfers !== undefined ? { transfers: input.transfers } : {}),
      ...(input.localMirrorUnc !== undefined ? { localMirrorUnc: input.localMirrorUnc } : {}),
    });

    // Pin the host key unless the caller brought its own file. rclone's sftp backend does NOT
    // verify a host key with `known_hosts_file` unset, so a target created without this is
    // trivially redirectable by an on-path attacker — and the GUI has no field for it, which is
    // exactly why the daemon does it rather than trusting the caller to. Failing here removes the
    // target again: an unpinned target is the outcome this must never silently produce.
    if (target.knownHostsFile === undefined) {
      try {
        const pinned = await pinHostKeys({
          configRoot: this.#paths.root,
          targetId: target.id,
          host: target.host,
          ...(target.port !== undefined ? { port: target.port } : {}),
        });
        await this.#directTargets.updateTarget(target.id, { knownHostsFile: pinned.path });
        this.#log.info('pinned SSH host keys for a direct target', {
          targetId: target.id,
          keys: pinned.fingerprints.length,
        });
        this.#activity.add({
          level: 'info',
          message:
            `Direct target "${target.displayName}" added — pinned ${String(pinned.fingerprints.length)} ` +
            'SSH host key(s); a change to them will stop syncing rather than trust a new machine',
        });
        this.#statusDirty();
        return this.#directTargets.require(target.id);
      } catch (err) {
        await this.#directTargets.removeTarget(target.id).catch(() => undefined);
        await forgetHostKeys(this.#paths.root, target.id);
        throw err;
      }
    }

    this.#activity.add({ level: 'info', message: `Direct target "${target.displayName}" added` });
    this.#statusDirty();
    return target;
  }

  async updateDirectTarget(targetId: string, patch: DirectTargetPatch): Promise<DirectTarget> {
    const target = await this.#directTargets.updateTarget(targetId, patch);
    this.#statusDirty();
    return target;
  }

  async removeDirectTarget(targetId: string): Promise<void> {
    const target = this.#directTargets.require(targetId);
    this.#directEngine.cancelVault(targetId);
    for (const pair of this.#directTargets.listFolders(targetId)) this.#progress.forget(pair.id);
    await this.#directTargets.removeTarget(targetId);
    await forgetHostKeys(this.#paths.root, targetId);
    this.#activity.add({ level: 'info', message: `Direct target "${target.displayName}" removed` });
    this.#statusDirty();
  }

  directTargetUsedByEvents(targetId: string): boolean {
    return this.#directTargets
      .listAllFolders()
      .some((p) => p.events?.hints?.targetId === targetId || p.events?.afterChange?.targetId === targetId);
  }

  async addDirectFolder(input: DirectFolderAddInput): Promise<DirectFolderPairInfo> {
    const pair = await this.#directTargets.addFolder({
      targetId: input.targetId,
      localPath: input.localPath,
      ...(input.remoteSubpath !== undefined ? { remoteSubpath: input.remoteSubpath } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.excludes !== undefined ? { excludes: input.excludes } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    });
    this.#activity.add({
      level: 'info',
      vaultId: input.targetId,
      pairId: pair.id,
      message: `Direct folder added: ${pair.localPath}`,
    });
    this.#statusDirty();
    return toPairInfo(pair);
  }

  async updateDirectFolder(
    targetId: string,
    pairId: string,
    patch: DirectFolderPatch,
  ): Promise<DirectFolderPairInfo> {
    const before = this.#directTargets.getFolder(targetId, pairId);
    const pair = await this.#directTargets.updateFolder(targetId, pairId, patch);
    // Same rule as the vault side (`updateFolder`, `baselineInvalidatedBy`): a changed `remoteSubpath`
    // or a changed `mode` describes a different Path2 for a two-way pair's bisync baseline. Reusing
    // it makes every later run abort as "retryable without --resync" forever, which the engine's own
    // gate cannot detect from the marker file alone — so drop it here, on exactly these transitions.
    if (baselineInvalidatedBy(before !== undefined ? toFolderPair(before) : undefined, toFolderPair(pair))) {
      this.#directEngine.cancel(pairId);
      this.#directScheduler.reset(pairId);
      await this.#directEngine.dropBaseline(targetId, pairId).catch((err: unknown) =>
        this.#log.warn('could not drop the direct bisync baseline after a folder change', {
          targetId,
          pairId,
          error: describe(err),
        }),
      );
    }
    // The events block decides which scheduler bucket (and so which interval) the pair is in; a
    // due time computed under the old interval would otherwise stand — up to 6 h after removing
    // the block, or the old ~15 min after adding it. Forgetting the state re-arms it, jittered, at
    // the new interval (`Scheduler` treats it as first sight).
    if (JSON.stringify(before?.events ?? null) !== JSON.stringify(pair.events ?? null)) {
      this.#directScheduler.reset(pairId);
    }
    this.#statusDirty();
    return toPairInfo(pair);
  }

  async removeDirectFolder(targetId: string, pairId: string): Promise<void> {
    this.#directEngine.cancel(pairId);
    await this.#directTargets.removeFolder(targetId, pairId);
    await this.#conflicts.clearPair(targetId, pairId);
    this.#progress.forget(pairId);
    this.#directScheduler.reset(pairId);
    await rm(pairStateDir(targetId, pairId, this.#paths.root), { recursive: true, force: true }).catch(
      (err: unknown) => this.#log.warn('could not remove the direct pair state dir', { error: describe(err) }),
    );
    this.#activity.add({ level: 'info', vaultId: targetId, pairId, message: 'Direct folder removed' });
    this.#statusDirty();
  }

  async directSyncNow(targetId: string, pairId?: string): Promise<string[]> {
    const target = this.#directTargets.require(targetId);
    const pairs = this.#directPairsFor(target.id, pairId).filter((pair) => pair.enabled);
    const jobIds: string[] = [];
    for (const pair of pairs) {
      this.#directScheduler.reset(pair.id);
      const promise = this.#directEngine.run({
        vaultId: target.id,
        pair: toFolderPair(pair),
        trigger: 'manual',
      });
      const job = this.#directEngine.jobFor(pair.id);
      if (job === undefined) {
        // The engine refused before queueing anything — surface why (it rejects immediately).
        await promise;
        continue;
      }
      promise.catch((err: unknown) =>
        this.#log.warn('direct sync job failed', { error: describe(err) }),
      );
      jobIds.push(job.jobId);
    }
    return jobIds;
  }

  async directCancelSync(targetId: string, pairId?: string): Promise<string[]> {
    this.#directTargets.require(targetId);
    if (pairId === undefined) return this.#directEngine.cancelVault(targetId);
    this.#directPairsFor(targetId, pairId);
    return this.#directEngine.cancel(pairId);
  }

  /** Re-establish a two-way direct pair's bisync baseline. Mirrors `resync()` for vault pairs. */
  async directResync(targetId: string, pairId: string): Promise<string> {
    this.#directTargets.require(targetId);
    const pair = this.#directPairsFor(targetId, pairId)[0];
    if (pair === undefined) throw new ControlError('not_found', 'no such folder pair on that direct target');
    this.#directScheduler.reset(pairId);
    const promise = this.#directEngine.resync({ vaultId: targetId, pair: toFolderPair(pair), trigger: 'manual' });
    const job = this.#directEngine.jobFor(pairId);
    if (job === undefined) {
      await promise;
      throw new ControlError('internal', 'the resync did not start');
    }
    promise.catch((err: unknown) => this.#log.warn('direct resync failed', { error: describe(err) }));
    this.#activity.add({
      level: 'warn',
      vaultId: targetId,
      pairId,
      message: 'Resync requested (baseline rebuild)',
    });
    return job.jobId;
  }

  #directPairsFor(targetId: string, pairId: string | undefined): DirectFolderPair[] {
    const folders = this.#directTargets.listFolders(targetId);
    if (pairId === undefined) return folders;
    const pair = folders.find((candidate) => candidate.id === pairId);
    if (pair === undefined) {
      throw new ControlError('not_found', 'no such folder pair on that direct target');
    }
    return [pair];
  }

  // ── DaemonPorts: machine backups ───────────────────────────────────────────

  async listMachineBackups(): Promise<MachineBackupStatus[]> {
    return this.#machineStatuses();
  }

  /**
   * Every configured machine with its status.
   *
   * Purely local: no repository listing, no network. `status()` is polled by every connected client,
   * and a `restic snapshots` per machine per poll would queue behind real transfers on the one
   * single-core bridge (ADR-0011). The red/green reading comes from `firstSnapshotAt`, which the
   * manager persists precisely so it need not be rediscovered; the restore-point list is whatever
   * an explicit `backup.restorePoints` last fetched, and simply absent until one has.
   *
   * `listed.points` is `listRestorePoints`'s result, which is now scoped to this machine's own
   * `machineTagFor` tag — load-bearing for the disagreement case below: without that scoping, a
   * repository holding an unrelated snapshot (a one-off manual `restic backup` test run, or any run
   * from before this tag existed) would make `listed.points.length > 0` true for a machine that has
   * never actually completed a run of its own, which is exactly the bug this scoping fixes.
   */
  #machineStatuses(): MachineBackupStatus[] {
    const now = Date.now();
    const quotaResetAt = this.#uploads.nextResetAt(now);
    return this.#machines.list().map((machine) => {
      // Always this daemon: a `mounted` executor means this machine runs restic *on behalf of*
      // another one, so the executing host is still us — the owner's name lives in the executor.
      const executedBy = hostname();
      const lastRun = machine.lastRun;
      const state = this.#machineState.get(machine.id);
      const activeRun = this.#machineRuns.get(machine.id);
      // A suspended run is reported as what it is to the person looking: not moving, waiting for
      // allowance, continuing by itself at `until`. The hold and the clock are the ones a stopped
      // run would show, so no client has to learn a new state.
      const running = activeRun !== undefined && !this.#isAsleep(activeRun);
      let hold = machineHold({ machine, state, running, quotaResetAt });
      if (hold?.kind === 'metered') {
        // Re-judged live: the connection may have changed since the refusal, and `needsDecision`
        // turns true with the clock, not with an event.
        const gate =
          this.#netCost !== undefined
            ? decideNetworkGate({ cost: this.#netCost, state: this.#netGate.state, now })
            : undefined;
        hold = gate?.kind === 'hold' ? gate.hold : undefined;
      }
      const nextRunAt = nextMachineRunAt({ machine, state, running, now });
      const progress = this.#machineProgress.get(machine.id);
      // How far the walk got — live, or where a suspended run is standing.
      const walked = progress ?? activeRun?.suspendedFrame;
      const scanTotal = this.#machineScanTotals.get(machine.id);
      const listed = this.#machineSnapshots.get(machine.id);
      // The repository is the authority on whether anything can be restored; `firstSnapshotAt` is
      // a cache of that fact, kept so a status poll never has to ask. They disagree in exactly one
      // case that matters: a machine adopted into the GUI from a repository seeded by hand, which
      // would otherwise read "cannot be recovered" while holding a fortnight of restore points.
      const { recoverable, latest } = restorePointReading(machine, listed?.points);
      const seed = recoverable
        ? undefined
        : seedProgressFor({
            machine,
            ...(scanTotal !== undefined ? { estimatedTotalBytes: scanTotal } : {}),
            // The live walk, so the seed figure moves while a run is on rather than only when one
            // finishes — which, on a nightly-braked seed, is never. See `seedProgressFor`.
            ...(walked !== undefined ? { walkedBytes: walked.bytesDone } : {}),
          });
      const status: MachineBackupStatus = {
        id: machine.id,
        displayName: machine.displayName,
        os: machine.os,
        repoPath: machine.repoPath,
        sourcePaths: [...machine.sourcePaths],
        excludes: [...machine.excludes],
        enabled: machine.enabled,
        dailyBudgetBytes: machine.dailyBudgetBytes,
        reserveBytes: machine.reserveBytes,
        ...(machine.burstWindowMinutes !== undefined ? { burstWindowMinutes: machine.burstWindowMinutes } : {}),
        ...(machine.burstReserveBytes !== undefined ? { burstReserveBytes: machine.burstReserveBytes } : {}),
        retention: { ...machine.retention },
        executor: machine.executor,
        executedBy,
        // The one honest reading: a snapshot exists, or nothing at all can be restored. Never a
        // byte percentage — an interrupted run commits nothing, however much it uploaded.
        protection: recoverable ? 'protected' : 'none',
        createdAt: machine.createdAt,
        updatedAt: machine.updatedAt,
        ...(machine.firstSnapshotAt !== undefined ? { firstSnapshotAt: machine.firstSnapshotAt } : {}),
        ...(lastRun !== undefined
          ? {
              lastRun: {
                id: lastRun.id,
                startedAt: lastRun.startedAt,
                phase: lastRun.phase,
                ok: lastRun.ok,
                errors: lastRun.errors,
                message: lastRun.message,
                ...(lastRun.finishedAt !== undefined ? { finishedAt: lastRun.finishedAt } : {}),
                ...(lastRun.stopped !== undefined ? { stopped: lastRun.stopped } : {}),
                ...(lastRun.snapshotId !== undefined ? { snapshotId: lastRun.snapshotId } : {}),
                ...(lastRun.uploadedBytes !== undefined ? { uploadedBytes: lastRun.uploadedBytes } : {}),
                ...(lastRun.incomplete === true ? { incomplete: true } : {}),
                ...(lastRun.unreadable !== undefined ? { unreadable: lastRun.unreadable } : {}),
                ...(lastRun.skippedMounts !== undefined ? { skippedMounts: lastRun.skippedMounts } : {}),
              },
            }
          : {}),
        ...(progress !== undefined ? { progress } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(listed !== undefined
          ? {
              restorePoints: listed.points.length,
              ...(latest !== undefined ? { latestRestorePoint: latest } : {}),
            }
          : {}),
        // A hold rather than a silent absence: "nothing is happening" and "you turned it off" look
        // identical on a card otherwise, and the pause switch is meant to be left off for days.
        ...(hold !== undefined ? { hold } : {}),
        ...(machine.lastRetention !== undefined ? { lastRetention: machine.lastRetention } : {}),
        // Always present from this daemon on: "untested" is a reading, and an absent field is how a
        // client recognises an OLDER daemon (unknown, not untested).
        proof: summariseProofs(machine.proofs ?? [], {
          now: new Date(now),
          ...(listed !== undefined ? { restorePointIds: listed.points.map((p) => p.id) } : {}),
        }),
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        // In `status` as well as on the event stream: the renderer's live map is wiped on
        // reconnect, and reopening the window during a long restore must not make it look idle.
        ...(this.#restoreProgress.get(machine.id) !== undefined
          ? { restore: this.#restoreProgress.get(machine.id) as RestoreProgressInfo }
          : {}),
        ...(this.#lastRestore.get(machine.id) !== undefined
          ? { lastRestore: this.#lastRestore.get(machine.id) as RestoreRunInfo }
          : {}),
      };
      return status;
    });
  }

  async createMachineBackup(input: MachineBackupCreateInput): Promise<MachineBackupInfo> {
    const machine = await this.#machines.create({
      displayName: input.displayName,
      os: input.os,
      ...(input.repoPath !== undefined ? { repoPath: input.repoPath } : {}),
      sourcePaths: input.sourcePaths,
      ...(input.excludes !== undefined ? { excludes: input.excludes } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.dailyBudgetBytes !== undefined ? { dailyBudgetBytes: input.dailyBudgetBytes } : {}),
      ...(input.reserveBytes !== undefined ? { reserveBytes: input.reserveBytes } : {}),
      ...(input.burstWindowMinutes !== undefined ? { burstWindowMinutes: input.burstWindowMinutes } : {}),
      ...(input.burstReserveBytes !== undefined ? { burstReserveBytes: input.burstReserveBytes } : {}),
      ...(input.retention !== undefined ? { retention: input.retention } : {}),
      ...(input.executor !== undefined ? { executor: input.executor } : {}),
    });
    this.#activity.add({
      level: 'info',
      message:
        `Machine backup "${machine.displayName}" added — no restore point yet, so this machine ` +
        'cannot be recovered until the first run completes',
    });
    this.#statusDirty();
    return this.#machineInfo(machine);
  }

  async recordMachineProof(machineId: string, report: RestoreProofReport): Promise<RestoreProofSummary> {
    const proof = await this.#machines.recordProof(machineId, report);
    this.#log.info('restore proof recorded', {
      machineId,
      tier: proof.tier,
      ok: proof.ok,
      ...(proof.snapshotId !== undefined ? { snapshotId: proof.snapshotId } : {}),
      ...(proof.reporter !== undefined ? { reporter: proof.reporter } : {}),
    });
    this.#statusDirty();
    const machine = this.#machines.require(machineId);
    const listed = this.#machineSnapshots.get(machineId);
    return summariseProofs(machine.proofs ?? [], {
      now: new Date(),
      ...(listed !== undefined ? { restorePointIds: listed.points.map((p) => p.id) } : {}),
    });
  }

  async updateMachineBackup(machineId: string, patch: MachineBackupPatch): Promise<MachineBackupInfo> {
    const before = this.#machines.require(machineId);
    const machine = await this.#machines.update(machineId, patch);
    if (patch.sourcePaths !== undefined || patch.excludes !== undefined) {
      // `#machineScanTotals` is a high-water mark by design (`seedProgressFor`'s doc) — correct for
      // a normal walk revealing more of the same tree over time, wrong the moment the tree itself
      // changes. Found live 2026-08-24: excluding two mounted filesystems that had no business being
      // walked (a 3.2 TB NAS mount, and a circular mount of this very Scramble account) cut the real
      // scope by ~95%, but the GUI kept showing the old ~1 TiB/16-day estimate indefinitely — nothing
      // ever resets a mark that only ever climbs. A scope change invalidates the old mark outright.
      this.#machineScanTotals.delete(machineId);
    }
    if (
      patch.dailyBudgetBytes !== undefined ||
      patch.reserveBytes !== undefined ||
      patch.burstWindowMinutes !== undefined ||
      patch.burstReserveBytes !== undefined
    ) {
      // A machine waiting for allowance was told when to try again under the OLD numbers. Dropping
      // that wait lets the next tick ask the start gate afresh — which either starts it or sets the
      // right time. A run in flight needs nothing: its poll reads the machine anew every minute.
      const state = this.#machineState.get(machineId);
      const suspended = this.#machineRuns.get(machineId)?.suspended;
      if (suspended !== undefined) {
        // A suspended run keeps its hold — it IS still waiting — and is simply asked again on the
        // next poll, under the new numbers.
        suspended.until = 0;
      } else if (state?.hold?.kind === 'waiting-for-quota') {
        delete state.pausedUntil;
        delete state.hold;
      }
    }
    if (patch.enabled !== undefined && patch.enabled !== before.enabled) {
      // Turning the switch off stops the run in flight, because that is what it is for: he travels
      // with the laptop on a mobile plan, and a pause that only takes effect after today's 68 GB
      // would be no pause at all. It costs nothing — restic keeps every pack it uploaded.
      if (!machine.enabled) this.#machineRuns.get(machineId)?.run.stop('paused');
      // Clearing the state is what makes "resume" mean resume: a stale back-off or quota pause from
      // before the trip would otherwise keep the machine idle after the user turned it back on.
      // Everything except what the machine has already spent this window — that must survive, or
      // the pause switch becomes a way to hand a machine a second full budget on the same day.
      if (machine.enabled) {
        // Through `currentWindowSpend`, so a machine paused before a restart and resumed after it
        // still carries what it spent — the persisted counter is the only copy left by then.
        const carried = currentWindowSpend(this.#machineState.get(machineId), machine);
        this.#machineState.set(machineId, {
          failures: 0,
          ...(carried !== undefined ? { windowSpend: carried } : {}),
        });
      }
      this.#activity.add({
        level: 'info',
        message: machine.enabled
          ? `Machine backup "${machine.displayName}" resumed — it continues from what is already uploaded`
          : `Machine backup "${machine.displayName}" paused — nothing already uploaded is lost`,
      });
    }
    this.#statusDirty();
    return this.#machineInfo(machine);
  }

  async removeMachineBackup(machineId: string): Promise<void> {
    const machine = this.#machines.require(machineId);
    this.#machineRuns.get(machineId)?.run.stop('user');
    await this.#machines.remove(machineId);
    this.#forgetMachine(machineId);
    this.#activity.add({
      level: 'info',
      message:
        `Machine backup "${machine.displayName}" removed from this device. Its restore points are ` +
        `untouched in ${machine.repoPath}.`,
    });
    this.#statusDirty();
  }

  /** Start a run now. Returns as soon as restic is spawned — the run itself takes hours. */
  async runMachineBackup(machineId: string): Promise<string> {
    const machine = this.#machines.require(machineId);
    if (!machine.enabled) {
      // `enabled` is the user's own switch ("I am on mobile data"), so an explicit Back-up-now must
      // not quietly override it — the remedy is one click away and says what it will do.
      throw new ControlError(
        'bad_request',
        `"${machine.displayName}" is paused — turn it back on to let it continue`,
      );
    }
    return this.#startMachineRun(machine);
  }

  /**
   * Stop the run in flight.
   *
   * Lossless: restic commits no snapshot but keeps every pack it uploaded and the next run
   * continues from there. `false` means there was nothing to stop — the correct answer, not a fault.
   */
  async cancelMachineBackup(machineId: string): Promise<boolean> {
    const machine = this.#machines.require(machineId);
    const active = this.#machineRuns.get(machineId);
    if (active === undefined) return false;
    active.run.stop('user');
    this.#activity.add({
      level: 'info',
      // `vaultId` carries a machine id here. Same deliberate reuse the direct targets make of it
      // (see the `#directEngine` handler): the field is the activity feed's generic "what is this
      // about" key, and a client filters on it without caring which of the three kinds it names.
      vaultId: machineId,
      message: `Machine backup "${machine.displayName}" stopped — everything already uploaded is kept`,
    });
    return true;
  }

  /**
   * List the machine's restore points, straight from the repository.
   *
   * Costs a round trip over the single-core bridge, which is why nothing calls it on a poll. The
   * answer is cached for `status()` so the card can show "last restore point 3 h ago" without
   * paying again.
   */
  async listRestorePoints(machineId: string, limit?: number): Promise<RestorePointInfo[]> {
    const machine = this.#machines.require(machineId);
    this.#assertBackupRunnable();
    const known = [...(machine.damagedSnapshots ?? []), ...(machine.unverifiedSnapshots ?? [])];
    const env = await this.#resticEnv(machine);
    const host = machine.executor.kind === 'mounted' ? machine.executor.snapshotHost : undefined;
    const result = await captureRestic({
      binary: this.#resticBinary(),
      args: coreRestic.buildSnapshotsArgs({
        ...(host !== undefined ? { host } : {}),
        ...(limit !== undefined ? { latest: limit } : {}),
        // The scope that makes this machine's restore-point list its OWN: without it a repository
        // holding any other snapshot (a one-off manual `restic backup` test run, anything from
        // before this tag existed) would be counted as this machine's, exactly as `roundtrip-test`
        // was live. See `machineTagFor`'s doc.
        tag: machineTagFor(machineId),
      }),
      env,
    });
    if (result.code !== 0) {
      const verdict = coreRestic.classifyResticExit({
        code: result.code,
        // restic's own words. They name the repository and the exit reason, never a secret: the
        // bridge password only ever reaches restic through the environment.
        exitMessage: firstLine(result.stderr),
        ...(result.spawnError !== undefined ? { spawnFailed: true } : {}),
      });
      if (verdict.failure === 'repo-missing') {
        // Not an error to report: a machine whose first run has not finished has no repository yet,
        // and "no restore points" is exactly the truth the panel should show.
        return [];
      }
      throw new ControlError(controlCodeForResticFailure(verdict.failure), verdict.message);
    }
    const points = coreRestic
      .parseRestorePoints(result.stdout)
      .map((point) => mapRestorePoint(point, this.#machines.get(machineId)?.damagedSnapshots));
    // Only a complete listing shows that a snapshot is gone.
    if (limit === undefined) {
      await this.#machines
        .dropMissingSnapshots(machineId, known, points.map((p) => p.id))
        .catch((err: unknown) => this.#log.warn('could not update the remembered snapshots', { error: describe(err) }));
    }
    this.#machineSnapshots.set(machineId, { at: Date.now(), points });
    this.#statusDirty();
    return points;
  }

  async browseRestorePoint(input: {
    machineId: string;
    snapshotId: string;
    path?: string;
    limit?: number;
  }): Promise<ControlResultMap['backup.browse']> {
    const machine = this.#machines.require(input.machineId);
    this.#assertBackupRunnable();
    const env = await this.#resticEnv(machine);
    // Translate ONCE, here, so everything downstream — the argv, the answer, and the `parent` a
    // client walks up with — speaks restic's own `/C/...` form and cannot disagree with itself.
    const path = input.path !== undefined ? resticRestore.snapshotPathFor(input.path, 'path') : undefined;
    const limit = input.limit ?? resticRestore.SNAPSHOT_LISTING_LIMIT;
    const result = await captureRestic({
      binary: this.#resticBinary(),
      args: resticRestore.buildLsArgs({
        snapshotId: input.snapshotId,
        ...(path !== undefined ? { path } : {}),
      }),
      env,
    },
    // NOT the 10-minute default every other restic command gets. A browse is an interactive click,
    // and it holds one of the handler's 16 GLOBAL in-flight slots while it runs — sixteen slow
    // listings would make `status` answer `busy` for every client on the daemon for ten minutes.
    // A listing that cannot answer inside a minute is one to give up on and retry.
    { timeoutMs: BROWSE_TIMEOUT_MS });
    if (result.code !== 0) {
      const verdict = coreRestic.classifyResticExit({
        code: result.code,
        exitMessage: firstLine(result.stderr),
        ...(result.spawnError !== undefined ? { spawnFailed: true } : {}),
      });
      throw new ControlError(controlCodeForResticFailure(verdict.failure), verdict.message);
    }

    const all = resticRestore.parseSnapshotEntries(result.stdout, limit + 1);
    // `ls` on a directory also emits every ancestor on the way down to it (`/C`, `/C/Users`, …) —
    // they are real nodes, not the listing that was asked for. Keep only the direct children of the
    // requested directory, which is what a browser draws.
    const root = path ?? '';
    const entries = all
      .filter((entry) => isDirectChildOf(entry.path, root))
      .slice(0, limit)
      .map((entry) => ({
        path: entry.path,
        displayPath: resticRestore.displayPathFor(entry.path),
        name: entry.name,
        kind: entry.kind,
        ...(entry.sizeBytes !== undefined ? { sizeBytes: entry.sizeBytes } : {}),
        ...(entry.modifiedAt !== undefined ? { modifiedAt: entry.modifiedAt } : {}),
      }));
    const here = path ?? '/';
    const parent = parentSnapshotPath(here);
    return {
      machineId: input.machineId,
      snapshotId: input.snapshotId,
      path: here,
      displayPath: resticRestore.displayPathFor(here),
      ...(parent !== undefined ? { parent } : {}),
      entries,
      ...(all.filter((e) => isDirectChildOf(e.path, root)).length > limit ? { truncated: true } : {}),
    };
  }

  /**
   * Start a restore, and refuse the two ways it could destroy something.
   *
   * 1. **One restore per machine.** Two concurrent restores into overlapping targets race each
   *    other file by file, and the loser's partial writes are indistinguishable from the winner's.
   * 2. **The target must be an empty or non-existent directory**, unless the caller says otherwise
   *    in as many words. restic reconstructs the whole source tree under the target and its default
   *    overwrite behaviour is `always`, so a target that already holds files is a silent overwrite
   *    of them. `allowNonEmpty` exists because an in-place recovery is a real thing a user may want
   *    — it just may never be the DEFAULT.
   */
  async restoreFromBackup(input: {
    machineId: string;
    snapshotId: string;
    target: string;
    include?: string[];
    dryRun?: boolean;
    verify?: boolean;
    allowNonEmpty?: boolean;
  }): Promise<ControlResultMap['backup.restore']> {
    const machine = this.#machines.require(input.machineId);
    this.#assertBackupRunnable();
    if (this.#restoreRuns.has(input.machineId)) {
      throw new ControlError('conflict', 'A restore is already running for this machine.');
    }
    // The mirror of `#startMachineRun`'s refusal, and for the same ADR-0011 reason: one bridge, one
    // core. Without this the exclusion was one-directional — a backup blocked a backup, but a
    // restore could start on top of a running backup and quietly halve both.
    if (this.#machineBackupActive()) {
      throw new ControlError(
        'busy',
        'a machine backup is running — a backup and a restore share the one bridge, so they take turns',
      );
    }
    const dryRun = input.dryRun === true;
    // Absoluteness is checked on the RAW string, before `resolve` — `resolve()` silently anchors a
    // relative path to the daemon's own working directory, which would make `buildRestoreArgs`'
    // own `isAbsolute` guard unreachable dead code. On homeserver that working directory is the
    // checked-out source tree, so `target: 'recovered'` (an easy typo for `D:\recovered`, and the
    // GUI's field is free text) would restore a whole-machine snapshot into the repository.
    if (!isAbsolute(input.target.trim())) {
      throw new ControlError(
        'bad_request',
        `The restore target must be an absolute path on ${hostname()}, got ` +
          `${JSON.stringify(input.target)} — a relative one would resolve against whatever ` +
          `directory the daemon happened to start in.`,
      );
    }
    const target = resolve(input.target.trim());
    // Claimed across the awaits below and released the moment they are over — everything from there
    // to `#restoreRuns.set` is synchronous, so there is no instant at which a restore that will run
    // is invisible to a backup deciding whether the bridge is free.
    let env: Record<string, string>;
    this.#restoreStarting += 1;
    try {
      if (!dryRun) await this.#assertRestoreTargetUsable(target, input.allowNonEmpty === true);
      env = await this.#resticEnv(machine);
      // Re-checked: a backup may have been allowed to start, or a suspended one woken, in the same
      // tick this restore passed its check — before the claim existed for it to see.
      if (this.#machineBackupActive()) {
        throw new ControlError(
          'busy',
          'a machine backup is running — a backup and a restore share the one bridge, so they take turns',
        );
      }
    } finally {
      this.#restoreStarting -= 1;
    }
    const restoreId = randomUUID();
    const startedAt = new Date().toISOString();
    const restorer = new resticRestore.ResticRestorer({ binary: this.#resticBinary() });
    const run = restorer.restore({
      machineId: input.machineId,
      restoreId,
      env,
      args: {
        snapshotId: input.snapshotId,
        target,
        ...(input.include !== undefined && input.include.length > 0 ? { include: input.include } : {}),
        ...(dryRun ? { dryRun: true } : {}),
        ...(input.verify === true ? { verify: true } : {}),
      },
      onProgress: (progress) => this.#onRestoreProgress(progress, dryRun),
    });
    this.#restoreRuns.set(input.machineId, run);
    this.#log.info('restore started', {
      machineId: input.machineId,
      restoreId,
      snapshotId: input.snapshotId,
      dryRun,
      // The target is a local path, never a secret, and it is the single most useful thing to have
      // in the log when a user asks "where did my files go".
      target,
    });
    this.#statusDirty();

    void run.done.then((outcome) => {
      this.#restoreRuns.delete(input.machineId);
      this.#restoreProgress.delete(input.machineId);
      const record: RestoreRunInfo = {
        restoreId,
        snapshotId: input.snapshotId,
        target,
        startedAt,
        finishedAt: new Date().toISOString(),
        ok: outcome.ok,
        incomplete: outcome.incomplete,
        dryRun,
        errors: outcome.errors,
        message: outcome.message,
        ...(outcome.restoredFiles !== undefined ? { restoredFiles: outcome.restoredFiles } : {}),
        ...(outcome.restoredBytes !== undefined ? { restoredBytes: outcome.restoredBytes } : {}),
        ...(outcome.skippedFiles !== undefined ? { skippedFiles: outcome.skippedFiles } : {}),
        ...(outcome.totalBytes !== undefined ? { totalBytes: outcome.totalBytes } : {}),
        ...(outcome.failed !== undefined ? { failed: outcome.failed } : {}),
      };
      this.#lastRestore.set(input.machineId, record);
      this.#log.info('restore finished', {
        machineId: input.machineId,
        restoreId,
        ok: outcome.ok,
        errors: outcome.errors,
        restoredBytes: outcome.restoredBytes ?? 0,
      });
      // A restore's errors are the one thing a user cannot diagnose from anywhere else, so unlike
      // a sync's they are written to the daemon log rather than only carried in a response.
      if (!outcome.ok) {
        for (const line of outcome.logTail.slice(-20)) this.#log.warn('restore output', { line });
      }
      // The terminal frame, for exactly the reason `#settleProgress` exists on the backup side: the
      // last `restoring` frame would otherwise be the newest word a client ever hears.
      this.#emit({
        type: 'backup.restore.progress',
        progress: {
          machineId: input.machineId,
          restoreId,
          phase: outcome.stopped === true ? 'stopped' : outcome.ok ? 'done' : 'error',
          filesDone: outcome.restoredFiles ?? 0,
          bytesDone: outcome.restoredBytes ?? 0,
          errors: outcome.errors,
          ...(outcome.totalBytes !== undefined ? { totalBytes: outcome.totalBytes } : {}),
          ...(outcome.failed !== undefined ? { failed: outcome.failed } : {}),
          ...(dryRun ? { dryRun: true } : {}),
        },
      });
      this.#statusDirty();
    });

    return { restoreId, dryRun, target };
  }

  async cancelRestore(machineId: string): Promise<boolean> {
    const run = this.#restoreRuns.get(machineId);
    if (run === undefined) return false;
    run.stop();
    return true;
  }

  #onRestoreProgress(progress: resticRestore.RestoreProgress, dryRun: boolean): void {
    const info: RestoreProgressInfo = {
      machineId: progress.machineId,
      restoreId: progress.restoreId,
      phase: progress.phase,
      filesDone: progress.filesDone,
      bytesDone: progress.bytesDone,
      errors: progress.errors,
      ...(progress.totalFiles !== undefined ? { totalFiles: progress.totalFiles } : {}),
      ...(progress.totalBytes !== undefined ? { totalBytes: progress.totalBytes } : {}),
      ...(progress.percentDone !== undefined ? { percentDone: progress.percentDone } : {}),
      ...(progress.filesSkipped !== undefined ? { filesSkipped: progress.filesSkipped } : {}),
      ...(progress.failed !== undefined ? { failed: progress.failed } : {}),
      ...(dryRun ? { dryRun: true } : {}),
    };
    this.#restoreProgress.set(progress.machineId, info);
    this.#emit({ type: 'backup.restore.progress', progress: info });
  }

  /**
   * Refuse a restore target that would overwrite something.
   *
   * A missing directory is fine (restic creates it). An existing EMPTY one is fine. An existing
   * non-empty one is refused unless the caller opted in, and a path that is a file is always
   * refused — restic would fail on it anyway, later and less clearly.
   */
  async #assertRestoreTargetUsable(target: string, allowNonEmpty: boolean): Promise<void> {
    // Never a directory this daemon is itself using. Same rule `VaultManager.addFolder` enforces
    // for sync roots and `buildBackupArgs` for `--backup-dir`, extended to the one write path that
    // did not have it: a whole-machine snapshot poured into the config root fills the volume that
    // `global.json`'s atomic writes need, and poured into a live bisync root it lands between
    // resyncs in a tree the engine believes it knows.
    const forbidden = this.#daemonOwnedPaths();
    for (const owned of forbidden) {
      if (pathsOverlap(target, owned)) {
        throw new ControlError(
          'bad_request',
          `The restore target ${target} is inside a folder this daemon is using itself ` +
            `(${owned}). Restore somewhere else and move the files afterwards.`,
        );
      }
    }

    // `lstat`, not `stat`: a symlink AT the target is refused outright rather than followed. It
    // also shrinks the check-then-write race below to something a local process cannot win by
    // swapping the path for a link to somewhere else.
    let info: Stats;
    try {
      info = await lstat(target);
    } catch {
      return; // does not exist yet — restic will create it
    }
    if (info.isSymbolicLink()) {
      throw new ControlError(
        'bad_request',
        `The restore target ${target} is a symbolic link. Give the real directory — a link can be ` +
          `re-pointed between this check and the write.`,
      );
    }
    if (!info.isDirectory()) {
      throw new ControlError('bad_request', `The restore target ${target} is not a directory.`);
    }
    if (allowNonEmpty) return;
    const entries = await readdir(target);
    if (entries.length > 0) {
      throw new ControlError(
        'conflict',
        `The restore target ${target} is not empty. A restore rebuilds the whole source tree ` +
          `underneath it and overwrites files of the same name, so pick an empty folder — or say ` +
          `explicitly that restoring over this one is what you want.`,
      );
    }
  }

  /**
   * Directories a restore may never be pointed at: this daemon's own state, and every local path
   * it is actively syncing.
   */
  #daemonOwnedPaths(): string[] {
    const out = [this.#paths.root];
    for (const vault of this.#vaults.list()) {
      for (const pair of vault.folders) out.push(pair.localPath);
    }
    for (const pair of this.#directTargets.listAllFolders()) out.push(pair.localPath);
    return out;
  }

  // ── central monitoring ─────────────────────────────────────────────────────

  /**
   * Starts the heartbeat reporter if `heartbeat.json` names a monitor; otherwise does nothing.
   *
   * This machine NEVER sends mail and holds no mail key: the central monitor (`hub.ts`, on an
   * always-on host) mails when this daemon is logged out, its restore point is old, or — the case a
   * machine cannot report about itself — when these heartbeats simply stop. Runs whether or not
   * auto-sync is on: a machine whose scheduler is off is exactly the one nobody is looking at.
   */
  async #startHeartbeat(): Promise<void> {
    let targets;
    try {
      targets = await loadHeartbeatConfig(this.#paths.root);
    } catch (err) {
      // A typo here must be loud, but must never keep a backup daemon from starting.
      this.#log.error('heartbeat.json is invalid — central monitoring is OFF', {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (targets === undefined) {
      if (existsSync(join(this.#paths.root, 'alerts.env'))) {
        // The per-machine mailer this replaced: silently dropping it would turn alerts off unnoticed.
        this.#log.warn(
          'alerts.env is IGNORED: machines no longer mail — alerts now come from the central monitor. ' +
            'Add heartbeat.json (see packages/daemon/monitor/README.md) to be monitored.',
        );
      } else {
        this.#log.info('central monitoring is off (no heartbeat.json)');
      }
      return;
    }
    const reporter = new HeartbeatReporter({
      targets,
      logger: this.#log,
      snapshot: async () => {
        const session = await this.#session.status();
        return {
          v: 1 as const,
          host: hostname(),
          platform: process.platform,
          daemonVersion: DAEMON_VERSION,
          sentAt: new Date().toISOString(),
          loggedIn: session.unreadable === true ? ('unknown' as const) : session.loggedIn,
          bridgeCondition: this.#bridge.status().condition,
          machines: this.#machines.list().map((machine) => ({
            id: machine.id,
            name: machine.displayName,
            enabled: machine.enabled,
            createdAt: machine.createdAt,
            ...(machine.firstSnapshotAt !== undefined ? { firstSnapshotAt: machine.firstSnapshotAt } : {}),
            ...(machine.lastRun !== undefined
              ? {
                  lastRun: {
                    ok: machine.lastRun.ok,
                    message: machine.lastRun.message.slice(0, 1_000),
                    ...(machine.lastRun.stopped !== undefined ? { stopped: machine.lastRun.stopped } : {}),
                    ...(machine.lastRun.finishedAt !== undefined ? { finishedAt: machine.lastRun.finishedAt } : {}),
                    ...(machine.lastRun.snapshotId !== undefined ? { snapshotId: machine.lastRun.snapshotId } : {}),
                    // Without these an exit-3 restore point read as a plain "ok" to the central monitor.
                    ...(machine.lastRun.incomplete === true ? { incomplete: true, errors: machine.lastRun.errors } : {}),
                  },
                }
              : {}),
          })),
        };
      },
    });
    this.#heartbeat = reporter;
    reporter.start();
    this.#log.info('central monitoring is on', { targets: targets.length });
  }

  async #stopHeartbeat(): Promise<void> {
    // A beat already in flight would spawn the CLI while everything is torn down.
    await this.#heartbeat?.stop();
    this.#heartbeat = undefined;
  }

  // ── the machine-backup executor ────────────────────────────────────────────

  /**
   * The unattended half: every minute, ask whether a machine is due and start at most one.
   *
   * Deliberately not `Scheduler`, which schedules folder pairs against vault intervals, bisync
   * baselines and staged byte budgets — none of which a machine backup has. What it needs instead
   * is one rule the sync scheduler must never have: **never give up**. A folder that stops syncing
   * is visible in the folder; a machine that stops backing itself up is visible nowhere until the
   * day it is needed.
   */
  #startMachineScheduler(): void {
    if (this.#machineTimer !== undefined) return;
    this.#machineTimer = setInterval(() => {
      void this.#machineTick();
    }, MACHINE_TICK_MS);
    this.#machineTimer.unref?.();
  }

  #stopMachineScheduler(): void {
    if (this.#machineTimer === undefined) return;
    clearInterval(this.#machineTimer);
    this.#machineTimer = undefined;
  }

  async #machineTick(): Promise<void> {
    if (this.#shutdownRequested || !this.#ready) return;
    // One restic at a time, across every machine: two runs would compete for the one bridge
    // (ADR-0011) and, worse, brake against the same account figure without seeing each other's
    // spending — the double-spend `UploadLedger`'s reservations exist to prevent, one layer up.
    //
    // A suspended run does not count (`#machineBackupActive`): it uploads nothing, and the machines
    // that would otherwise queue behind a multi-week seed get their turn while it sleeps.
    if (this.#machineBackupActive()) return;

    const now = Date.now();
    for (const machine of this.#machines.list()) {
      // This machine's run exists and is asleep; its own poll wakes it (`#resumeTick`).
      if (this.#machineRuns.has(machine.id)) continue;
      const state = this.#machineState.get(machine.id);
      const due = nextMachineRunAt({ machine, state, running: false, now });
      if (due === undefined || due > now) continue;
      try {
        await this.#startMachineRun(machine);
        this.#refusalLogged.delete(machine.id);
      } catch (err) {
        // A refusal is not a fault and has already recorded a hold; the log line is for an operator
        // reading the journal, not for the user, who reads the card. Logged when the reason changes and
        // at most hourly while it repeats. "Not logged in" is a warn: nothing gets backed up until a
        // person signs in again (Workstation logged it at info once a minute for 11 days).
        const reason = describe(err);
        const last = this.#refusalLogged.get(machine.id);
        if (last === undefined || last.reason !== reason || now - last.at >= 60 * 60_000) {
          this.#refusalLogged.set(machine.id, { reason, at: now });
          const fields = { machineId: machine.id, reason };
          if (err instanceof ControlError && err.code === 'logged_out') {
            this.#log.warn('a scheduled machine backup did not start: not logged in to Scramble Cloud', fields);
          } else {
            this.#log.info('a scheduled machine backup did not start', fields);
          }
        }
      }
      // One per tick either way: a run was started, or a refusal has just set a pause worth
      // respecting before the next machine is considered.
      return;
    }
  }

  /**
   * Everything that must be true before restic is spawned, then spawn it.
   *
   * The order is the point. Each gate below is something that, left to be discovered by restic,
   * either costs a full tree walk to learn or produces a snapshot that is quietly wrong — and the
   * quota gate is last of them because it is the only one that spends a subprocess to answer.
   */
  async #startMachineRun(machine: MachineBackup): Promise<string> {
    if (this.#shutdownRequested) {
      throw new ControlError('busy', 'the daemon is shutting down');
    }
    const existing = this.#machineRuns.get(machine.id);
    if (existing !== undefined && this.#isAsleep(existing)) {
      // "Back up now" on a machine whose run is asleep means "carry on now", not "start a second
      // one". The same gate decides as on any poll; all the request changes is that it is asked at
      // once instead of at `until`.
      await this.#resumeTick(machine.id, existing, machine, true);
      if (this.#machineRuns.get(machine.id) === existing && existing.suspended === undefined) {
        return existing.runId;
      }
      const hold = this.#machineState.get(machine.id)?.hold;
      throw new ControlError(
        'busy',
        this.#machineBackupActive() || this.#restoreActive()
          ? `"${machine.displayName}" is paused and continues as soon as the backup or restore now running is done`
          : `"${machine.displayName}" is paused. ${hold !== undefined ? holdMessage(hold) : 'It continues by itself.'}`,
      );
    }
    if (existing !== undefined || this.#machineStarting === machine.id) {
      throw new ControlError('busy', `"${machine.displayName}" is already backing up`);
    }
    if (this.#machineBackupActive()) {
      throw new ControlError(
        'busy',
        'another machine backup is running — they share one bridge and one daily allowance',
      );
    }
    // A RESTORE counts too. It is exactly as bridge-bound as a backup (ADR-0011: one saturating
    // core), so letting the two run together makes both slower and pushes the bridge towards the
    // `saturated` probe path during the one window where a human is watching a recovery.
    if (this.#restoreActive()) {
      throw new ControlError(
        'busy',
        'a restore is running — a backup and a restore share the one bridge, so they take turns',
      );
    }
    // Claimed before the first `await`, released in the `finally` below.
    this.#machineStarting = machine.id;
    try {
      return await this.#spawnMachineRun(machine);
    } finally {
      this.#machineStarting = undefined;
    }
  }

  /** The pre-flight and the spawn itself. Only ever called with the start claim held. */
  async #spawnMachineRun(machine: MachineBackup): Promise<string> {
    this.#assertBackupRunnable();

    // A metered connection (a phone hotspot, a link Windows marks metered) is somebody's data plan.
    // A FRESH reading, not the cached one: this is the moment bytes start to move.
    const gate = await this.#networkGateDecision(true);
    if (gate.kind === 'hold') {
      throw this.#refuseMachine(machine, gate.hold, 'busy');
    }

    // A path, never a value: `RESTIC_PASSWORD` would put the passphrase in this process's
    // environment for every child to inherit. Checked here because restic reports a missing file as
    // exit 12, whose message is "wrong passphrase" and sends the user looking for the wrong thing.
    const passwordFile = resticPasswordFile(this.#paths.root);
    const problem = await passwordFileProblem(passwordFile);
    if (problem !== undefined) {
      throw this.#refuseMachine(
        machine,
        { kind: 'error', since: new Date().toISOString(), message: problem },
        'bad_request',
      );
    }

    const executor = machine.executor;
    const sourcePaths = executor.kind === 'mounted' ? [executor.mountPath] : machine.sourcePaths;
    if (executor.kind === 'mounted' && !(await mountLooksMounted(executor.mountPath))) {
      throw this.#refuseMachine(
        machine,
        {
          kind: 'error',
          since: new Date().toISOString(),
          message:
            `${executor.mountPath} is empty, so ${machine.displayName} does not look mounted. ` +
            `Backing it up now would commit a restore point saying the machine holds no files.`,
        },
        'bad_request',
      );
    }
    // The same refusal for a machine backing up its own tree: a declared mount (fstab, a systemd
    // mount unit) under a source path that is not mounted now is an unplugged disk, and walking its
    // empty mount point would record everything on it as deleted.
    // An unplugged disk is NOT a reason to back up nothing: everything else is still backed up, the
    // missing mount is excluded for this run, and the result carries a warning (`skippedMounts`).
    let skippedMounts: string[] | undefined;
    if (executor.kind !== 'mounted') {
      const missing = await declaredMountsMissing(machine);
      if (missing.length > 0) {
        skippedMounts = missing;
        this.#log.warn('machine backup runs without a declared mount that is not mounted', {
          machineId: machine.id,
          missing,
        });
      }
    }

    // THE BRAKE. Read live rather than from the cached snapshot: `status()`'s copy may be five
    // minutes old, and five minutes is several gigabytes at full bridge speed.
    await this.#session.refreshAccount();
    const quota = this.#uploadStatus();
    const startNow = Date.now();
    // Through `currentWindowSpend`, never `#machineState` alone — on a daemon that has just started
    // that map is empty, and a restart is exactly what a braked seed lives through.
    const spentBefore = windowSpentBytes(currentWindowSpend(this.#machineState.get(machine.id), machine), {
      resetAt: quota.nextResetAt,
      now: startNow,
    });
    const decision = decideQuotaBrake({
      quota,
      machine,
      // The budget is per quota WINDOW, not per run: a night already braked at it must not get the
      // whole thing again five minutes later, which is what a restart-dropped pause or a manual
      // "Back up now" used to do.
      spentThisWindowBytes: spentBefore,
      // The clock is what opens the machine's burst window shortly before the reset — and only a
      // reset time that is the server's own may be read against it.
      now: startNow,
      resetKnown: this.#resetTimeIsAccounts(),
    });
    if (decision.kind === 'refuse') {
      throw this.#refuseMachine(machine, decision.hold, 'busy');
    }
    const brake = decision.brake;

    const env = await this.#resticEnv(machine);
    const seeding = machine.firstSnapshotAt === undefined;
    if (seeding) await this.#ensureRepository(machine, env);

    // Decided BEFORE spawning, and it has to be: verified live, `--use-fs-snapshot` without
    // elevation is fatal rather than a warning — no snapshot, no fallback. Without it restic simply
    // skips every file Windows holds open, which is a real backup of everything readable and NOT a
    // restorable Windows, so the run is tagged `no-vss` (derived by `buildBackupArgs`, never by us).
    const useFsSnapshot = machine.os === 'windows' && (await windowsRunsElevated(this.#env));

    // Immediately before the walk, so the dump is always the same age as the snapshot carrying it.
    // Cannot throw; a failure is recorded inside the dump rather than costing the run.
    await this.#captureSystemLayout(machine);

    // The gate's first look was many awaits ago (a `scramble-cli info` alone can stall for minutes),
    // and the laptop may have moved onto a hotspot since. Look again at the moment bytes start.
    const gateNow = await this.#networkGateDecision(true);
    if (gateNow.kind === 'hold') throw this.#refuseMachine(machine, gateNow.hold, 'busy');

    const cacheDir = defaultResticCacheDir(this.#env);
    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    const run = this.#restic.backup({
      machineId: machine.id,
      runId,
      env,
      args: {
        sourcePaths,
        os: machine.os,
        excludes: skippedMounts !== undefined ? [...machine.excludes, ...skippedMounts] : machine.excludes,
        // Backing up restic's cache of this very repository would be circular, and it grows every
        // run. Omitted rather than guessed when the environment gives no home to anchor it to.
        ...(cacheDir !== undefined ? { resticCacheDir: cacheDir } : {}),
        // `machineTagFor` is UNCONDITIONAL — every run this machine ever makes must carry it, so
        // `listRestorePoints`'s `--tag` filter is complete from the very first run rather than
        // needing a migration. `SEED_TAG` stays seed-only and purely informational: retention must
        // never be scoped by it, or a policy that ignored the seed snapshot would keep it forever.
        tags: [machineTagFor(machine.id), ...(seeding ? [SEED_TAG] : [])],
        ...(useFsSnapshot ? { useFsSnapshot: true } : {}),
        ...(executor.kind === 'mounted' ? { host: executor.snapshotHost } : {}),
      },
      onProgress: (progress) => {
        this.#onMachineProgress(progress);
      },
    });

    const poll = setInterval(() => {
      void this.#pollQuotaBrake(machine.id);
    }, QUOTA_POLL_MS);
    poll.unref?.();
    // Seeded with the figure the start gate just read, so the FIRST poll already has to see a newer
    // one. Left undefined it would accept the start gate's reading as if it were its own and hand a
    // run whose `info` is already failing one free minute.
    const startObservedAt = this.#session.account()?.observedAt;
    const active: ActiveMachineRun = {
      runId,
      startedAt,
      run,
      brake,
      env,
      sourcePaths,
      useFsSnapshot,
      poll,
      unreadableTicks: 0,
      window: {
        resetAt: quota.nextResetAt,
        startRemainingBytes: brake.startedWithBytes,
        spentBeforeBytes: spentBefore,
      },
      lastRemainingBytes: brake.startedWithBytes,
      ...(skippedMounts !== undefined ? { skippedMounts } : {}),
      ...(startObservedAt !== undefined ? { lastObservedAt: startObservedAt } : {}),
      ...(gateNow.viaAllowance && gateNow.capBytes !== undefined
        ? { meteredStartUsedBytes: this.#uploadStatus().usedBytes }
        : {}),
    };
    this.#machineRuns.set(machine.id, active);
    this.#setMachineHold(machine.id, undefined);

    this.#log.info('machine backup started', {
      machineId: machine.id,
      runId,
      useFsSnapshot,
      spendableBytes: brake.spendableBytes,
      stopAtBytes: brake.stopAtBytes,
      brakeMode: brake.mode ?? 'normal',
    });
    this.#activity.add({
      level: 'info',
      // `vaultId` carries the machine id — see the note in `cancelMachineBackup`.
      vaultId: machine.id,
      message:
        `Backing up "${machine.displayName}" — up to ${gib(brake.spendableBytes)} of today's ` +
        `upload allowance${useFsSnapshot ? '' : ', without a VSS snapshot (files in use are skipped)'}`,
    });
    this.#statusDirty();

    active.settled = run.done.then(
      (outcome) => this.#settleMachineRun(machine.id, active, outcome),
      (err: unknown) => {
        // `ResticBackupRun.done` never rejects; if it somehow does, the run must still be released
        // or the machine is stuck as "already backing up" for the daemon's lifetime.
        this.#log.error('a machine backup ended unexpectedly', { error: describe(err) });
        clearInterval(active.poll);
        this.#machineRuns.delete(machine.id);
        // …and a client must be told, on the same path that would normally tell it. Without this
        // the last `uploading` frame stands as the newest word on this machine and its card claims
        // a run that no longer exists — the one thing this feature may never do.
        this.#settleProgress(machine.id, active.runId, 'error');
        this.#statusDirty();
      },
    );
    return runId;
  }

  /**
   * One tick of the brake: re-read the account's own allowance and stop if this run has spent what
   * it was allowed.
   *
   * Stopping is the entire mechanism — there is no rate limit. Laurenz's decision: run at full
   * speed, stop at the budget, continue when the window reopens (`features/Machine-Restore-Points`
   * §0). What it protects against is `DailyUploadQuotaExceeded`, a non-retryable 403 that would
   * take the vault syncs down with it for the rest of the window.
   *
   * A tick that cannot read the figure is excused — one failed `scramble-cli info` is a hiccup —
   * but only a few times: past that the run is uploading with nothing able to stop it, which is the
   * one state a brake exists to prevent. See `decideBrakeTick`.
   */
  async #pollQuotaBrake(machineId: string): Promise<void> {
    const active = this.#machineRuns.get(machineId);
    if (active === undefined || active.brakeCause !== undefined) return;
    // Stopped by the user, the pause switch or a shutdown: it is on its way out and no longer the
    // brake's to freeze or to wake.
    if (active.run.stopRequested() !== undefined) return;
    const machine = this.#machines.get(machineId);
    if (machine === undefined) return;
    if (active.suspended !== undefined) {
      // Asleep: the question is no longer "must it stop" but "may it carry on".
      try {
        await this.#resumeTick(machineId, active, machine);
      } catch (err) {
        // Nothing is uploading, so a failed look costs nothing and the next poll looks again. The
        // one bound that matters — how long a run may stay frozen — is checked before anything in
        // there can throw.
        this.#log.warn('could not decide whether a suspended machine backup may continue', {
          machineId,
          error: describe(err),
        });
      }
      return;
    }
    try {
      await this.#brakeTick(machineId, active, machine);
    } catch (err) {
      // A tick that THREW read no figure, so it is an unreadable tick and must be counted as one.
      // Left uncounted it is the same unbounded blind run `MAX_UNREADABLE_QUOTA_TICKS` exists to
      // prevent, reached through a different door: `setInterval` keeps firing, so a *persistent*
      // throw in here would poll forever, stop nothing, and never once increment the counter that
      // would have stopped it. The ceiling and the outcome are deliberately identical to
      // `decideBrakeTick`'s — the two cases differ only in how the reading failed.
      if (this.#machineRuns.get(machineId) !== active || active.brakeCause !== undefined) return;
      // Already frozen by the tick that then threw: nothing is uploading, so nothing is blind.
      // Or stopped by someone while the tick was awaiting: it is on its way out, and labelling that
      // a quota brake would put the wrong reason in the log and on the run.
      if (active.suspended !== undefined || active.run.stopRequested() !== undefined) return;
      const ticks = active.unreadableTicks + 1;
      active.unreadableTicks = ticks;
      this.#log.warn('a machine backup quota-brake poll failed', {
        machineId,
        error: describe(err),
        unreadableTicks: ticks,
      });
      if (ticks < unreadableTickLimit(active.lastRemainingBytes, MIN_RESERVE_BYTES)) return;
      this.#brakeRun(machineId, active, machine, 'quota-unreadable');
    }
  }

  /** One brake tick, as it would run if nothing went wrong. See {@link Daemon.#pollQuotaBrake}. */
  async #brakeTick(
    machineId: string,
    active: ActiveMachineRun,
    machine: MachineBackup,
  ): Promise<void> {
    try {
      await this.#session.refreshAccount();
    } catch {
      // `refreshAccount` does not throw; a read that failed simply leaves `observedAt` where it was,
      // and this tick counts as unreadable below.
    }
    // Re-read: `refreshAccount` awaited, and the run may have settled in the meantime.
    if (this.#machineRuns.get(machineId) !== active || active.brakeCause !== undefined) return;
    if (active.suspended !== undefined || active.run.stopRequested() !== undefined) return;
    // Before the allowance question: a metered link ends the run whatever the allowance says.
    if (await this.#meteredTick(machineId, active)) return;
    const quota = this.#uploadStatus();
    const observedAt = this.#session.account()?.observedAt;
    // How long this run may go blind depends on how much room it had the last time anyone could
    // see: ten minutes with tens of GB left, three when it is close to the floor.
    const maxUnreadableTicks = unreadableTickLimit(active.lastRemainingBytes, MIN_RESERVE_BYTES);
    const verdict = decideBrakeTick({
      quota,
      brake: active.brake,
      unreadableTicks: active.unreadableTicks,
      ...(observedAt !== undefined ? { observedAt } : {}),
      ...(active.lastObservedAt !== undefined ? { lastObservedAt: active.lastObservedAt } : {}),
      maxUnreadableTicks,
      // The stop line is recomputed from every fresh reading: the machine's burst window opening
      // lowers it under a run in flight, and a reset re-bases it onto the new window's budget.
      policy: { machine, window: active.window, now: Date.now(), resetKnown: this.#resetTimeIsAccounts() },
    });

    if (verdict.kind === 'continue') {
      active.unreadableTicks = verdict.unreadableTicks;
      if (verdict.observedAt !== undefined) {
        active.lastObservedAt = verdict.observedAt;
        const remaining = accountRemainingBytes(quota);
        active.lastRemainingBytes = remaining;
        if (verdict.rolled === true) {
          // The allowance reset under this run. From here on it is the new window's run: what it
          // spent before belongs to a window that is over, so the spending mark starts again.
          active.rolled = true;
          delete active.lowestRemainingBytes;
          this.#log.info('machine backup carried on into a new upload-allowance window', {
            machineId,
            remainingBytes: remaining,
          });
        }
        if (verdict.window !== undefined) active.window = verdict.window;
        if (verdict.brake !== undefined) {
          if ((verdict.brake.mode ?? 'normal') !== (active.brake.mode ?? 'normal')) {
            this.#log.info('machine backup stop line moved', {
              machineId,
              brakeMode: verdict.brake.mode ?? 'normal',
              stopAtBytes: verdict.brake.stopAtBytes,
              remainingBytes: remaining,
            });
          }
          active.brake = verdict.brake;
        }
        // The high-water mark of this run's spending, for the window counter the settle path keeps.
        active.lowestRemainingBytes = Math.min(active.lowestRemainingBytes ?? remaining, remaining);
      } else {
        // `info`, not `debug`: a blind tick is rare, it is the only warning before a run is stopped
        // for blindness, and the week the NAS seed lost to exactly this left no trace of WHY the
        // figure was unreadable at the default log level.
        const refreshError = this.#session.lastAccountError();
        this.#log.info('the account upload figure did not refresh this tick', {
          machineId,
          unreadableTicks: verdict.unreadableTicks,
          maxUnreadableTicks,
          ...(refreshError !== undefined ? { error: refreshError } : {}),
        });
      }
      return;
    }

    let cause: BrakeCause;
    if (verdict.cause === 'quota-unreadable') {
      cause = 'quota-unreadable';
      const refreshError = this.#session.lastAccountError();
      this.#log.warn('machine backup braked: the upload allowance has been unreadable too long', {
        machineId,
        unreadableTicks: verdict.unreadableTicks,
        maxUnreadableTicks,
        ...(refreshError !== undefined ? { error: refreshError } : {}),
      });
    } else {
      // A tick can find the allowance reset AND the new window's line already reached. The settle
      // path charges and pauses by `active.window`, so it has to be the window the run stopped in.
      if (verdict.rolled === true) {
        active.rolled = true;
        delete active.lowestRemainingBytes;
      }
      if (verdict.window !== undefined) active.window = verdict.window;
      // The reading that reached the line is part of what this run spent. It used to be left out —
      // only `continue` ticks moved the mark — so the charge fell one poll short of the budget, the
      // very next gate found a sliver of it "unspent", and a run that had just been braked was
      // allowed to start again.
      const remaining = accountRemainingBytes(quota);
      active.lowestRemainingBytes = Math.min(active.lowestRemainingBytes ?? remaining, remaining);
      cause = stopCauseFor(quota, machine);
      this.#log.info('machine backup hit the upload-allowance brake', {
        machineId,
        cause,
        brakeMode: verdict.mode,
        remainingBytes: remaining,
      });
    }
    this.#brakeRun(machineId, active, machine, cause);
  }

  /**
   * Act on a brake verdict: freeze the run where it stands, or — where a process cannot be frozen
   * (Windows) — stop it, as every braked run was stopped before 2026-11-15.
   *
   * Freezing is the point of ADR-0019. A stopped run commits no snapshot, so the next one has no
   * parent and re-reads everything already stored before it reaches new data; on a 1.69 TB machine
   * that re-read outlasts the day and the seed never finishes. A frozen one carries on tomorrow from
   * the file it was on.
   */
  #brakeRun(machineId: string, active: ActiveMachineRun, machine: MachineBackup, cause: BrakeCause): void {
    if (active.run.suspend()) {
      this.#noteSuspended(machineId, active, machine, cause);
      return;
    }
    active.brakeCause = cause;
    active.run.stop('quota-brake');
  }

  /**
   * Everything that has to be true the moment a run is frozen.
   *
   * It is settled like a run that ended — charged, held, and reported as not moving — without
   * ending: the three things a client and the next start gate rely on must not wait for a process
   * that may sleep for a day.
   */
  #noteSuspended(machineId: string, active: ActiveMachineRun, machine: MachineBackup, cause: BrakeCause): void {
    const now = Date.now();
    const state = this.#machineStateFor(machineId);

    // Charged NOW, not when the run eventually ends: the budget is per window, and the gate that
    // decides whether this run may be woken — or whether "Back up now" may wake it — must already
    // see what it spent. Persisted for the same reason `recordRun` persists it: a restart is the
    // other way a braked machine could be handed its budget twice.
    const windowSpend = this.#chargeMachineWindow(machineId, state, active, undefined);
    if (windowSpend !== undefined) {
      void this.#machines.recordWindowSpend(machineId, windowSpend).catch((err: unknown) => {
        this.#log.warn('could not persist a suspended machine backup\'s spending', { error: describe(err) });
      });
    }
    // …and exactly once. From here the run's own window starts where it stands, so settling a run
    // that is stopped while asleep finds nothing further to charge, and one that is woken gets a
    // window of its own from the resume gate.
    active.window = windowAfterCharge(active.window, active.lowestRemainingBytes);
    delete active.lowestRemainingBytes;
    active.chargedInParts = true;

    const plan = suspendPlan({
      cause,
      machine,
      resetAt: active.window.resetAt,
      now,
      resetKnown: this.#resetTimeIsAccounts(),
    });
    active.suspended = { since: now, until: plan.until, cause };
    active.unreadableTicks = 0;
    state.failures = 0;
    state.pausedUntil = plan.until;
    state.hold = plan.hold;

    // A client's progress map knows only frames, and the last one says "uploading". It must be told
    // the run is not moving, on the same path a settled run tells it — the durable half (the hold,
    // the clock) is in `status`.
    const lastFrame = this.#machineProgress.get(machineId);
    if (lastFrame !== undefined) active.suspendedFrame = lastFrame;
    this.#settleProgress(machineId, active.runId, 'stopped');

    this.#log.info('machine backup suspended at the upload-allowance brake', {
      machineId,
      runId: active.runId,
      cause,
      until: new Date(plan.until).toISOString(),
      pid: active.run.pid,
    });
    this.#activity.add({
      level: 'info',
      vaultId: machineId,
      message: `Machine backup "${machine.displayName}" is paused where it stands. ${holdMessage(plan.hold)}`,
    });
    this.#statusDirty();
  }

  /**
   * One poll of a suspended run: may it carry on?
   *
   * Cheap until it matters. Before `until` nothing is read at all; while another backup or a restore
   * holds the bridge nothing is read either, because the answer could not be acted on. Only then is
   * the account asked, and `decideResume` — the start gate, by another name — decides.
   *
   * @param immediately `true` for an explicit "Back up now": ask at once instead of at `until`.
   */
  async #resumeTick(
    machineId: string,
    active: ActiveMachineRun,
    machine: MachineBackup,
    immediately = false,
  ): Promise<void> {
    const suspended = active.suspended;
    if (suspended === undefined || this.#shutdownRequested) return;
    // The pause switch stops a run (and that stop is already on its way); it never wakes one.
    if (!machine.enabled || active.run.stopRequested() !== undefined) return;
    const at = Date.now();
    // Bounded first, and without reading anything: a run frozen this long is stopped whatever the
    // account says and whether or not it can be read at all — see `MAX_SUSPEND_MS`.
    if (at - suspended.since >= MAX_SUSPEND_MS) {
      this.#stopSuspended(machineId, active, 'it has been paused for longer than a day and a half');
      return;
    }
    if (!immediately && at < suspended.until) return;
    if (this.#machineBackupActive() || this.#restoreActive()) return;
    try {
      this.#assertBackupRunnable();
    } catch {
      // Bridge down or signed out: waking restic now would only have it fail every upload. It keeps
      // its place; the bound above is what ends this if it never comes back.
      return;
    }
    // A frozen run wakes only onto a connection the start gate would have accepted: it may have been
    // frozen on the LAN and be waking on a hotspot.
    const wakeGate = await this.#networkGateDecision(true);
    if (this.#machineRuns.get(machineId) !== active || active.suspended !== suspended) return;
    if (wakeGate.kind === 'hold') {
      suspended.until = Date.now() + RESUME_AFTER_STOP_MS;
      this.#machineStateFor(machineId).pausedUntil = suspended.until;
      return;
    }
    // The start gate's other refusal, and it matters MORE here: a run frozen for a day on a mounted
    // executor may wake to a mount that dropped meanwhile. restic would walk an empty directory,
    // report the files as gone, and commit a restore point saying the machine holds nothing.
    const executor = machine.executor;
    if (executor.kind === 'mounted' && !(await mountLooksMounted(executor.mountPath))) {
      if (this.#machineRuns.get(machineId) !== active || active.suspended !== suspended) return;
      const state = this.#machineStateFor(machineId);
      suspended.until = Date.now() + RESUME_AFTER_STOP_MS;
      state.pausedUntil = suspended.until;
      if (state.hold?.kind !== 'error') {
        this.#log.warn('a suspended machine backup stays suspended: its source is not mounted', {
          machineId,
          mountPath: executor.mountPath,
        });
      }
      this.#setMachineHold(machineId, {
        kind: 'error',
        since: state.hold?.kind === 'error' ? state.hold.since : new Date().toISOString(),
        message:
          `${executor.mountPath} is empty, so ${machine.displayName} does not look mounted. The backup ` +
          `stays paused where it is and continues once the mount is back.`,
      });
      return;
    }

    if (executor.kind !== 'mounted') {
      const missing = await declaredMountsMissing(machine);
      if (missing.length > 0) {
        if (this.#machineRuns.get(machineId) !== active || active.suspended !== suspended) return;
        const state = this.#machineStateFor(machineId);
        suspended.until = Date.now() + RESUME_AFTER_STOP_MS;
        state.pausedUntil = suspended.until;
        if (state.hold?.kind !== 'error') {
          this.#log.warn('a suspended machine backup stays suspended: a declared mount is missing', {
            machineId,
            missing,
          });
        }
        this.#setMachineHold(machineId, {
          kind: 'error',
          since: state.hold?.kind === 'error' ? state.hold.since : new Date().toISOString(),
          message: missingMountsMessage(machine.displayName, missing, true),
        });
        return;
      }
    }

    await this.#session.refreshAccount();
    // Re-read after the await: the run may have been stopped, or another one may have been allowed
    // to start (`#machineStarting` is claimed synchronously, exactly so this can see it).
    if (this.#machineRuns.get(machineId) !== active || active.suspended !== suspended) return;
    if (active.brakeCause !== undefined || this.#shutdownRequested) return;
    if (active.run.stopRequested() !== undefined) return;
    if (this.#machineBackupActive() || this.#restoreActive()) return;

    const quota = this.#uploadStatus();
    const state = this.#machineStateFor(machineId);
    const verdictAt = Date.now();
    const verdict = decideResume({
      quota,
      machine,
      spentThisWindowBytes: windowSpentBytes(currentWindowSpend(state, machine), {
        resetAt: quota.nextResetAt,
        now: verdictAt,
      }),
      now: verdictAt,
      resetKnown: this.#resetTimeIsAccounts(),
      suspendedAt: suspended.since,
    });

    if (verdict.kind === 'give-up') {
      this.#stopSuspended(machineId, active, 'it has been paused for longer than a day and a half');
      return;
    }
    if (verdict.kind === 'wait') {
      suspended.until = verdict.until;
      state.pausedUntil = verdict.until;
      state.hold = verdict.hold;
      this.#statusDirty();
      return;
    }

    if (!active.run.resume()) {
      // The process is there (it has not settled) and will not wake. Stopping is the only thing left
      // that cannot leave a frozen restic behind.
      this.#stopSuspended(machineId, active, 'it could not be woken');
      return;
    }
    delete active.suspended;
    // `suspendedFrame` stays: until restic's next frame arrives it is still the newest word on how
    // far the walk got, and a run braked again within the minute would otherwise record none.
    active.brake = verdict.brake;
    active.window = verdict.window;
    active.unreadableTicks = 0;
    active.lastRemainingBytes = verdict.brake.startedWithBytes;
    delete active.lowestRemainingBytes;
    // The gate just read a fresh figure, so the first poll after the wake must see a newer one —
    // the same rule a start follows.
    const observedAt = this.#session.account()?.observedAt;
    if (observedAt !== undefined) active.lastObservedAt = observedAt;
    delete state.pausedUntil;
    delete state.hold;

    this.#log.info('machine backup resumed from where it was suspended', {
      machineId,
      runId: active.runId,
      suspendedForMs: verdictAt - suspended.since,
      spendableBytes: verdict.brake.spendableBytes,
      stopAtBytes: verdict.brake.stopAtBytes,
      brakeMode: verdict.brake.mode ?? 'normal',
    });
    this.#activity.add({
      level: 'info',
      vaultId: machineId,
      message:
        `Machine backup "${machine.displayName}" continues where it paused — up to ` +
        `${gib(verdict.brake.spendableBytes)} of the upload allowance`,
    });
    this.#statusDirty();
  }

  /** End a suspended run for real. It settles like any braked run that was stopped. */
  #stopSuspended(machineId: string, active: ActiveMachineRun, why: string): void {
    const suspended = active.suspended;
    if (suspended === undefined || active.brakeCause !== undefined) return;
    active.brakeCause = suspended.cause;
    this.#log.warn('a suspended machine backup is being stopped', {
      machineId,
      runId: active.runId,
      why,
      suspendedForMs: Date.now() - suspended.since,
    });
    // `stop` wakes the process first, so restic gets to remove its repository lock.
    active.run.stop('quota-brake');
  }

  /** Record the outcome of a finished run, and decide when the next one may start. */
  async #settleMachineRun(
    machineId: string,
    active: ActiveMachineRun,
    reported: coreRestic.ResticBackupOutcome,
  ): Promise<void> {
    clearInterval(active.poll);
    const finishedAt = new Date().toISOString();
    // Before the run is released below: until it is recorded, the scheduler would see yesterday's
    // run and start the next one while this question is still open.
    const { state: shadowCopyState, eventIds } = await checkShadowCopy({
      outcome: reported,
      useFsSnapshot: active.useFsSnapshot,
      sourcePaths: active.sourcePaths,
      startedAt: Date.parse(active.startedAt),
      finishedAt: Date.parse(finishedAt),
      ...(this.#systemRoot !== undefined ? { systemRoot: this.#systemRoot } : {}),
      // A daemon on its way out does not wait for a query: the run is recorded now, as unverified.
      signal: this.#shutdownAbort.signal,
      run: (file, args, timeoutMs) => runFixedCommand(file, args, timeoutMs, this.#shutdownAbort.signal),
    });
    const outcome = shadowCopy.applyShadowCopyState(reported, shadowCopyState);
    if (shadowCopyState !== 'intact') {
      this.#log.warn('machine backup: shadow copy lost or not verifiable, retention skipped', {
        machineId,
        runId: active.runId,
        shadowCopy: shadowCopyState,
        eventIds,
      });
    }
    if (this.#machineRuns.get(machineId) === active) this.#machineRuns.delete(machineId);
    // Read, not yet dropped (`#settleProgress` does that): it is the only record of how far a
    // STOPPED run got. restic prints its summary at the end of a completed run and nowhere else, so
    // an interrupted one — which is every night of a quota-braked seed — reports no processed bytes.
    const lastFrame = this.#machineProgress.get(machineId) ?? active.suspendedFrame;

    const committed = outcome.ok && outcome.snapshotId !== undefined;
    const phase: MachineBackupPhase =
      outcome.stopped !== undefined ? 'stopped' : outcome.ok ? 'done' : 'error';
    // The summary when there is one, the last live frame when there is not. Both are restic's own
    // count of source bytes walked, and everything walked before a stop IS in the repository (the
    // packs and index survive the interrupt) — so this is what tells the seed how far it has got.
    // Never invented: absent when restic reported neither.
    const processedBytes = outcome.processedBytes ?? lastFrame?.bytesDone;
    const processedFiles = outcome.processedFiles ?? lastFrame?.filesDone;
    // A run interrupted before its summary has no `outcome.unreadable`, but the live frames leading
    // up to the stop already accumulated one — same fallback shape as processedBytes/processedFiles.
    const unreadable = outcome.unreadable ?? lastFrame?.unreadable;
    const record: MachineBackupRun = {
      id: active.runId,
      machineId,
      startedAt: active.startedAt,
      finishedAt,
      phase,
      ok: outcome.ok,
      errors: outcome.errors,
      // `--skip-if-unchanged` exits 0 without committing anything when nothing has changed since
      // the last restore point. Reporting that as "restore point created" would put a date on the
      // card that no snapshot backs.
      message:
        outcome.ok && !committed
          ? 'Nothing had changed since the last restore point.'
          : runMessageFor({
              message: outcome.message,
              ...(outcome.stopped !== undefined ? { stopped: outcome.stopped } : {}),
              ...(active.brakeCause !== undefined ? { brakeCause: active.brakeCause } : {}),
              ...(active.meteredStop !== undefined ? { meteredStop: active.meteredStop } : {}),
            }),
      ...(outcome.stopped !== undefined ? { stopped: outcome.stopped } : {}),
      // Also on a run that lost its shadow copy: failed, but the snapshot is in the repository.
      ...(outcome.snapshotId !== undefined ? { snapshotId: outcome.snapshotId } : {}),
      ...(outcome.uploadedBytes !== undefined ? { uploadedBytes: outcome.uploadedBytes } : {}),
      ...(processedBytes !== undefined ? { processedBytes } : {}),
      ...(processedFiles !== undefined ? { processedFiles } : {}),
      ...(outcome.incomplete ? { incomplete: true } : {}),
      ...(unreadable !== undefined ? { unreadable } : {}),
      ...(active.skippedMounts !== undefined ? { skippedMounts: active.skippedMounts } : {}),
    };

    this.#settleProgress(machineId, active.runId, phase, {
      ...(processedFiles !== undefined ? { filesDone: processedFiles } : {}),
      ...(processedBytes !== undefined ? { bytesDone: processedBytes } : {}),
      errors: outcome.errors,
      ...(unreadable !== undefined ? { unreadable } : {}),
    });
    const state = this.#machineStateFor(machineId);
    // Charged BEFORE anything is written or decided: `dailyBudgetBytes` is a per-window budget, so
    // the next run — five minutes later after a restart, or immediately on a manual "Back up now" —
    // must start with this already deducted. It rides along on `recordRun`'s write so the counter
    // reaches disk in the same fsync as the run that produced it, and neither can land without the
    // other.
    const windowSpend = this.#chargeMachineWindow(machineId, state, active, outcome.uploadedBytes);
    try {
      await this.#machines.recordRun(
        machineId,
        record,
        windowSpend,
        shadowCopyState === 'unknown',
      );
    } catch (err) {
      // Not fatal, and the in-memory counter above stands either way — a config dir that cannot be
      // written must not also hand this machine its budget again on the next run.
      this.#log.warn('could not persist a machine-backup run', { error: describe(err) });
    }

    // Fold restic's bytes into the ledger. It is NOT the brake — the account's own figure is, and
    // it already counts these — but it is the only way this device's own share of the day's
    // allowance includes them, which is what the vault-sync planner sizes itself against while the
    // server figure is stale, and what the GUI attributes to this machine. Only ever available
    // from a completed run's summary; a stopped one contributes nothing here and the account figure
    // covers the difference.
    if (outcome.uploadedBytes !== undefined && outcome.uploadedBytes > 0) {
      this.#uploads.record(outcome.uploadedBytes);
      void this.#uploads
        .flush()
        .catch((err: unknown) =>
          this.#log.warn('could not persist the upload ledger', { error: describe(err) }),
        );
    }

    const brakeCause = active.brakeCause;
    if (active.meteredStop !== undefined && outcome.stopped === 'paused') {
      // Stopped for the connection, not by the pause switch: the machine stays enabled and the gate
      // decides when it may start again. The hold is the gate's own verdict at this moment.
      state.failures = 0;
      state.pausedUntil = Date.now() + RESUME_AFTER_STOP_MS;
      const gate =
        this.#netCost !== undefined
          ? decideNetworkGate({ cost: this.#netCost, state: this.#netGate.state, now: Date.now() })
          : undefined;
      // Through the setter, not a bare assignment, so the card's activity feed says why it stopped.
      this.#setMachineHold(machineId, gate?.kind === 'hold' ? gate.hold : undefined);
    } else if (outcome.stopped === 'quota-brake' && brakeCause === 'quota-unreadable') {
      // NOT `waiting-for-quota`: nothing is known to have run out. The figure went dark, so the run
      // was stopped rather than left uploading unbraked, and it resumes on the ordinary
      // `RESUME_AFTER_STOP_MS` retry the moment `scramble-cli info` answers again. No pause of its
      // own — the start gate refuses by itself while the figure is still unreadable.
      state.failures = 0;
      delete state.pausedUntil;
      state.hold = { kind: 'quota-unreadable', message: QUOTA_UNREADABLE_STOPPED_TEXT };
    } else if (outcome.stopped === 'quota-brake') {
      // The run's own window is the server's figure, so that is the clock. And not necessarily the
      // reset itself: a machine with a burst window is due again when that opens, which is what lets
      // it use what is left of today instead of only starting on tomorrow.
      //
      // When that reset time has already passed, the run stopped in a window's last minute (a burst
      // pushes right up to it, and the server still says `Reset in: 00:00` then). The refill is
      // seconds away — so a short retry, and the start gate reads the real figure. NOT the ledger's
      // `nextResetAt()`: that is a rolling 24 h estimate and would park the machine for up to a day.
      const settledAt = Date.now();
      const resetAt = active.window.resetAt;
      const braked = this.#machines.get(machineId);
      const until =
        resetAt <= settledAt
          ? settledAt + RESUME_AFTER_STOP_MS
          : braked !== undefined
            ? quotaResumeAt(braked, { resetAt, now: settledAt })
            : resetAt;
      state.failures = 0;
      state.pausedUntil = until;
      state.hold = {
        kind: 'waiting-for-quota',
        until,
        cause: brakeCause === 'reserve-reached' ? 'reserve-reached' : 'budget-spent',
      };
    } else if (outcome.stopped === 'user') {
      state.failures = 0;
      // Stop is not the pause switch, so the nightly schedule continues — but starting again two
      // minutes after someone pressed Stop reads as ignoring them.
      state.pausedUntil = Date.now() + USER_STOP_COOLDOWN_MS;
      delete state.hold;
    } else if (outcome.stopped !== undefined) {
      state.failures = 0;
      delete state.pausedUntil;
      delete state.hold;
    } else if (outcome.ok) {
      state.failures = 0;
      delete state.pausedUntil;
      delete state.hold;
    } else {
      state.failures += 1;
      delete state.pausedUntil;
      state.hold = { kind: 'error', since: finishedAt, message: outcome.message };
    }

    this.#activity.add({
      // A stop is not a failure: the quota brake, the pause switch and the user's own Stop all end
      // a run early on purpose, and painting them red teaches the user to ignore the colour.
      level: outcome.ok || outcome.stopped !== undefined ? 'info' : 'error',
      vaultId: machineId,
      message: `Machine backup "${this.#machines.get(machineId)?.displayName ?? machineId}": ${record.message}`,
    });
    this.#log.info('machine backup finished', {
      machineId,
      runId: active.runId,
      ok: outcome.ok,
      ...(outcome.stopped !== undefined ? { stopped: outcome.stopped } : {}),
      exitCode: outcome.exitCode,
      ...(outcome.uploadedBytes !== undefined ? { uploadedBytes: outcome.uploadedBytes } : {}),
      ...(brakeCause !== undefined ? { brakeCause } : {}),
      // A failed run's reason used to exist only in `lastRun`, which the next run overwrites.
      ...(!outcome.ok && outcome.stopped === undefined ? { message: record.message.slice(0, 500) } : {}),
    });
    // The first error of a failure used to exist nowhere once the run was over (`logTail` was
    // dropped here) — see `failedRunLogTail`.
    const failedTail = failedRunLogTail(outcome);
    if (failedTail !== undefined) {
      this.#log.warn('machine backup failed — restic output', {
        machineId,
        runId: active.runId,
        exitCode: outcome.exitCode,
        ...(failedTail.signal !== undefined ? { signal: failedTail.signal } : {}),
        lines: failedTail.lines,
      });
    }
    this.#statusDirty();

    // Neither follow-up is worth spawning into a daemon that is on its way out: the bridge they
    // would talk to is already stopping, and both are safe to skip — a stale lock ages out on its
    // own, and retention is due again after the next run.
    if (this.#shutdownRequested || this.#shutdownAbort.signal.aborted) return;
    // A hard kill (which is the only kind Windows has for a child) leaves the repository lock
    // behind, and every later run then exits 11 until it ages out. Clearing the stale one is the
    // documented remedy; `--remove-all` is deliberately NOT used, because a lock younger than
    // restic's staleness window may belong to a live writer.
    if (outcome.failure === 'repo-locked') {
      await this.#runResticCommand(machineId, active.env, coreRestic.buildUnlockArgs(), 'unlock');
    }
    // Retention is a SEPARATE job, never inline in the backup argv: a run of failed nights must
    // never be able to prune the last good snapshot. Only after one that actually committed.
    // Never after a run that left a missing disk out: only the OLDER snapshots still hold that disk's
    // files, and pruning them while it is away would delete its backup. Nor after one whose shadow
    // copy was lost or could not be checked: the older ones may be the last complete ones.
    if (
      shadowCopy.mayApplyRetention({
        outcome,
        ...(active.skippedMounts !== undefined ? { skippedMounts: active.skippedMounts } : {}),
        shadowCopy: shadowCopyState,
      })
    ) {
      await this.#runRetention(machineId, active.env);
    }
    // `reported`, not `outcome`: a lost copy already turned the outcome into a failure.
    const skipped = shadowCopy.retentionSkippedByShadowCopy(
      {
        outcome: reported,
        ...(active.skippedMounts !== undefined ? { skippedMounts: active.skippedMounts } : {}),
        shadowCopy: shadowCopyState,
      },
      new Date().toISOString(),
    );
    if (skipped !== undefined) {
      await this.#machines.recordRetention(machineId, skipped);
      this.#statusDirty();
    }
  }

  /** Stop every run in flight and wait for restic to release its repository lock. */
  async #stopMachineRuns(reason: 'shutdown' | 'user'): Promise<void> {
    if (reason === 'shutdown') this.#shutdownAbort.abort();
    // Bounded, and bounded SHORT: restic answers an interrupt by finishing the pack in flight and
    // removing its repository lock, but the process wrapper's own shutdown timeout ends in
    // `process.exit()` — and exiting while restic is still alive orphans a child that uploads at
    // full speed with nothing left to brake it. A lock left behind costs one delayed run;
    // `killChildrenNow()` is the backstop for the rest.
    await stopAndSettle([...this.#machineRuns.values()], reason, MACHINE_STOP_WAIT_MS);
  }

  /**
   * A live frame from restic.
   *
   * Its own event, not `sync.progress`: restic's `scanning` phase has no `SyncPhase` to fold into,
   * and a machine id in `SyncProgress.vaultId` would file a whole-machine capture into the
   * renderer's per-folder progress map. Unthrottled because `RESTIC_PROGRESS_FPS` already fixes the
   * rate at one frame per second — a quarter of what a busy rclone emits.
   */
  #onMachineProgress(progress: MachineBackupProgress): void {
    // A frame that was already in the pipe when restic was frozen. The client has been told the run
    // is not moving; this would un-tell it, and nothing would correct that for a day.
    const current = this.#machineRuns.get(progress.machineId);
    if (current !== undefined && this.#isAsleep(current)) return;
    const info = mapMachineProgress(progress);
    this.#machineProgress.set(progress.machineId, info);
    if (progress.totalBytes !== undefined && progress.totalBytes > 0) {
      // The LARGEST seen, not the newest. restic discovers the tree while it walks it, so
      // `total_bytes` climbs from near zero over the first minutes of every run — taking the newest
      // made the machine's estimated size collapse each night, and with it the seed percentage
      // (215 GB captured "of" 12 GB scanned so far). Erring high understates progress, which is the
      // only direction this feature may err in.
      const seen = this.#machineScanTotals.get(progress.machineId) ?? 0;
      if (progress.totalBytes > seen) this.#machineScanTotals.set(progress.machineId, progress.totalBytes);
    }
    this.#emit({ type: 'backup.progress', progress: info });
  }

  /**
   * The frame that says a run has stopped — and the only place a cached one is dropped while the
   * machine still exists. (`#forgetMachine` drops one too, but only for a machine being removed:
   * its card is gone from `status` in the same breath, so there is nobody left to tell.)
   *
   * A client's live-progress map is keyed by machine and fed by nothing but these events, so
   * without a terminal frame the last `uploading` one stands as the newest word on this machine and
   * its card reads "backing up" for ever. Sent rather than left to be inferred from the next
   * `status`, for the same reason `ProgressThrottle` lets a terminal sync frame bypass the throttle
   * entirely: the frame that says "it stopped" is the one frame that may never be dropped or
   * delayed. Emitting it and clearing `#machineProgress` in one call is what keeps a reconnecting
   * client and a connected one from disagreeing about whether a run is still going.
   *
   * It carries counts and nothing else. No ETA, no current file, no percentage: nothing about a
   * settled run is still in motion. Everything durable — the outcome, the hold, whether anything
   * can be restored — travels in `status`, which is the only source that survives a reconnect.
   */
  #settleProgress(
    machineId: string,
    runId: string,
    phase: MachineBackupPhase,
    final: { filesDone?: number; bytesDone?: number; errors?: number; unreadable?: string[] } = {},
  ): void {
    const lastFrame = this.#machineProgress.get(machineId);
    this.#machineProgress.delete(machineId);
    const unreadable = final.unreadable ?? lastFrame?.unreadable;
    this.#emit({
      type: 'backup.progress',
      progress: {
        machineId,
        runId,
        phase,
        filesDone: final.filesDone ?? lastFrame?.filesDone ?? 0,
        bytesDone: final.bytesDone ?? lastFrame?.bytesDone ?? 0,
        errors: final.errors ?? lastFrame?.errors ?? 0,
        ...(lastFrame?.totalFiles !== undefined ? { totalFiles: lastFrame.totalFiles } : {}),
        ...(lastFrame?.totalBytes !== undefined ? { totalBytes: lastFrame.totalBytes } : {}),
        ...(unreadable !== undefined ? { unreadable } : {}),
      },
    });
  }

  /**
   * Create the repository if it is not there yet — checked, never assumed.
   *
   * `restic init` against the wrong path produces an *empty* repository that then reports "no
   * restore point" for a machine that may have a fortnight of them, so the absence is proven first
   * with the cheapest call restic has. A wrong passphrase must NOT init: that would create a second
   * repository beside the real one and silently start seeding into it.
   */
  async #ensureRepository(machine: MachineBackup, env: Record<string, string>): Promise<void> {
    const probe = await captureRestic({
      binary: this.#resticBinary(),
      args: coreRestic.buildCatConfigArgs(),
      env,
    });
    if (probe.code === 0) return;
    if (probe.code !== coreRestic.RESTIC_EXIT.repoMissing) {
      const verdict = coreRestic.classifyResticExit({
        code: probe.code,
        exitMessage: firstLine(probe.stderr),
        ...(probe.spawnError !== undefined ? { spawnFailed: true } : {}),
      });
      throw this.#refuseMachine(
        machine,
        { kind: 'error', since: new Date().toISOString(), message: verdict.message },
        controlCodeForResticFailure(verdict.failure),
      );
    }

    this.#log.info('creating a restic repository', { machineId: machine.id, repoPath: machine.repoPath });
    const init = await captureRestic({
      binary: this.#resticBinary(),
      args: coreRestic.buildInitArgs(),
      env,
    });
    if (init.code !== 0) {
      const verdict = coreRestic.classifyResticExit({
        code: init.code,
        exitMessage: firstLine(init.stderr),
        ...(init.spawnError !== undefined ? { spawnFailed: true } : {}),
      });
      throw this.#refuseMachine(
        machine,
        { kind: 'error', since: new Date().toISOString(), message: verdict.message },
        controlCodeForResticFailure(verdict.failure),
      );
    }
    this.#activity.add({
      level: 'info',
      vaultId: machine.id,
      message:
        `Created the backup repository for "${machine.displayName}" at ${machine.repoPath}. It is ` +
        `encrypted by restic with the passphrase in ${RESTIC_PASSWORD_FILE} — without that file, ` +
        `nothing in it can ever be read again.`,
    });
  }

  /**
   * Dump the machine's disk/boot layout into a directory the backup is about to walk.
   *
   * restic restores files onto a filesystem that already exists; it holds none of the facts that
   * describe how that filesystem is laid out — partition table, LVM structure, the UUIDs
   * `/etc/fstab` mounts by, or the EFI boot entries (which live in motherboard firmware and are on
   * no disk at all). Without them a byte-perfect restore still does not boot. These are a few
   * kilobytes; capturing them turns "I have all my data" into "I can rebuild this machine".
   *
   * Runs immediately BEFORE the backup so the dump is always same-age as the snapshot carrying it,
   * and lives under the config root, which a whole-machine source already includes.
   *
   * **Never throws.** A layout command that is missing, refused for want of privileges, or slow is
   * recorded as a failure inside the dump's own README and the run continues — a machine that
   * captured its data but not its partition table is vastly better than one that captured neither.
   * Only ever attempted for a `self` executor: for a `mounted` one the layout of interest belongs to
   * the *owner* machine, which this daemon cannot see through a filesystem mount.
   */
  async #captureSystemLayout(machine: MachineBackup): Promise<void> {
    if (machine.executor.kind !== 'self') return;
    // Disks are DISCOVERED, never assumed: `sfdisk --dump` needs an explicit device (verified live
    // 2026-09-07 — it answers "sfdisk: no disk device specified" and writes nothing), and the
    // reference machine turned out to carry two disks where one was expected. A machine whose disks
    // cannot be listed simply gets no partition dump, recorded as missing, rather than a command
    // that fails on every run.
    let disks: string[] = [];
    let inventory = '';
    const hints: { hasLvmMember?: boolean; efiFirmware?: boolean } = {};
    if (machine.os === 'linux') {
      const found = await captureCommand(
        systemLayout.LINUX_DISK_DISCOVERY,
        systemLayout.SYSTEM_LAYOUT_TIMEOUT_MS,
      );
      if (found.code === 0) disks = systemLayout.parseDiskPaths(found.stdout);
      const inv = await captureCommand(rawBoot.LINUX_BLOCK_INVENTORY, systemLayout.SYSTEM_LAYOUT_TIMEOUT_MS);
      if (inv.code === 0) {
        inventory = inv.stdout;
        const parsed = rawBoot.parseBlockInventory(inv.stdout);
        hints.hasLvmMember = parsed.some((d) => d.partitions.some((p) => p.fstype === 'LVM2_member'));
      } else {
        this.#log.warn('raw boot capture skipped: could not list block devices', { error: firstLine(inv.stderr) });
      }
      hints.efiFirmware = existsSync('/sys/firmware/efi');
    }
    const commands = systemLayout.systemLayoutCommands(machine.os, { disks });
    if (commands.length === 0) return;

    const dir = join(this.#paths.root, systemLayout.SYSTEM_LAYOUT_DIRNAME);
    const results: systemLayout.SystemLayoutResult[] = [];
    try {
      await mkdir(dir, { recursive: true });
    } catch (err) {
      this.#log.warn('could not create the system-layout directory', { error: describe(err) });
      return;
    }

    for (const command of commands) {
      // Privileged reads are attempted through `sudo -n` — non-interactive, so a machine without
      // passwordless sudo fails instantly and is RECORDED as missing rather than hanging on a
      // password prompt no one is there to answer.
      const argv =
        command.needsRoot && process.platform !== 'win32'
          ? ['sudo', '-n', ...command.argv]
          : [...command.argv];
      const result = await captureCommand(argv, systemLayout.SYSTEM_LAYOUT_TIMEOUT_MS);
      const verdict = systemLayout.classifyLayoutOutput(command, result, hints);
      const ok = verdict.ok;
      try {
        await writeFile(
          join(dir, command.file),
          result.code === 0 ? result.stdout.slice(0, systemLayout.SYSTEM_LAYOUT_MAX_BYTES) : '',
          'utf8',
        );
      } catch {
        /* the README below still records what happened */
      }
      results.push({
        file: command.file,
        ok,
        ...(ok
          ? verdict.note !== undefined
            ? { note: verdict.note }
            : {}
          : {
              error: firstLine(result.stderr) || `exit ${String(result.code ?? 'spawn-failed')}`,
              ...(command.needsRoot ? { needsRoot: true } : {}),
            }),
      });
    }

    // The byte-exact half: disk edges + boot partitions + the script that applies them. Linux only
    // (Windows has no equivalent we have verified), and it never throws.
    if (machine.os === 'linux' && inventory !== '') await this.#captureRawBoot(dir, inventory);

    try {
      await writeFile(
        join(dir, 'README.md'),
        systemLayout.systemLayoutReadme({
          os: machine.os,
          machineName: machine.displayName,
          capturedAt: new Date().toISOString(),
          commands,
          results,
        }),
        'utf8',
      );
    } catch (err) {
      this.#log.warn('could not write the system-layout README', { error: describe(err) });
    }
    const missing = results.filter((r) => !r.ok).length;
    this.#log.info('system layout captured', {
      machineId: machine.id,
      captured: results.length - missing,
      missing,
    });
  }

  /**
   * Capture the bytes a file-level restore point cannot hold — see `rawBoot.ts` for what, why, and
   * what honestly is not preserved. Written under `<layout dir>/raw/` so the very snapshot this run
   * produces carries them: the restore point is then one thing, not a snapshot plus a side file.
   *
   * **Never throws, never fails the run.** Every read is `sudo -n head|tail|cat` on a device (no
   * output path, nothing to modify). A short read, a refusal or a timeout is recorded in the
   * manifest's `failed` list and the capture carries on; a stale capture from an earlier run is
   * removed so the manifest never describes bytes that are not the same age as the snapshot.
   */
  #rawCaptureRunning = false;

  async #captureRawBoot(layoutDir: string, inventory: string): Promise<void> {
    // Two overlapping runs would each delete the other's files and renames.
    if (this.#rawCaptureRunning) return;
    this.#rawCaptureRunning = true;
    try {
      const rawDir = join(layoutDir, rawBoot.RAW_DIRNAME);
      const scriptPath = join(layoutDir, rawBoot.RESTORE_SCRIPT_FILE);
      // FIRST, unconditionally, before anything that can return or throw: whatever a previous run
      // left is stale by definition, and a stale script beside a new snapshot is worse than none.
      await rm(rawDir, { recursive: true, force: true });
      await rm(scriptPath, { force: true });
      await chmod(layoutDir, 0o700);

      const disks = rawBoot.parseBlockInventory(inventory);
      const plan = rawBoot.planRawCaptures(disks);
      // mkdir's mode does not tighten an existing directory, and these may carry initramfs keyfiles.
      await mkdir(rawDir, { recursive: true, mode: 0o700 });
      await chmod(rawDir, 0o700);
      const deadline = Date.now() + rawBoot.RAW_OVERALL_DEADLINE_MS;

      const files: rawBoot.RawManifestEntry[] = [];
      const failed: Array<{ file: string; error: string }> = [];
      for (const job of plan.jobs) {
        if (Date.now() > deadline) {
          failed.push({ file: job.file, error: 'overall raw-capture deadline reached' });
          continue;
        }
        const dest = join(rawDir, job.file);
        // `timeout` runs AS ROOT inside sudo, so it can kill the reader; the daemon's own SIGKILL
        // to a root-owned sudo is refused (EPERM) and would leave `cat /dev/…` running for ever.
        // `nice`/`ionice` keep a multi-GiB read from starving the machine's real workload.
        const r = await captureRawToFile(
          [
            'sudo', '-n', 'nice', '-n', '19', 'timeout', '-s', 'KILL', String(Math.ceil(rawBoot.RAW_CAPTURE_TIMEOUT_MS / 1000)),
            ...job.argv,
          ],
          `${dest}.part`,
          job.bytes,
          rawBoot.RAW_CAPTURE_TIMEOUT_MS,
        );
        if (r.error !== undefined) {
          await rm(`${dest}.part`, { force: true });
          failed.push({ file: job.file, error: r.error });
          continue;
        }
        await rename(`${dest}.part`, dest);
        files.push({
          file: job.file,
          kind: job.kind,
          disk: job.disk,
          device: job.device,
          ...(job.partition !== undefined ? { partition: job.partition } : {}),
          bytes: r.bytes,
          sha256: r.sha256,
          ...(job.offsetBytes !== undefined ? { offsetBytes: job.offsetBytes } : {}),
        });
      }
      const manifest: rawBoot.RawManifest = {
        schema: 1,
        capturedAt: new Date().toISOString(),
        disks: disks.map((d) => ({ name: d.name, sizeBytes: d.sizeBytes, tableType: d.tableType, partitions: d.partitions })),
        files,
        skipped: plan.skipped,
        failed,
      };
      await writeFile(join(rawDir, rawBoot.RAW_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
      const script = join(layoutDir, rawBoot.RESTORE_SCRIPT_FILE);
      await writeFile(script, rawBoot.restoreDiskScript(manifest), { mode: 0o700 });
      await chmod(script, 0o700);
      this.#log.info('raw boot structures captured', {
        files: files.length,
        bytes: files.reduce((n, f) => n + f.bytes, 0),
        failed: failed.length,
        skipped: plan.skipped.length,
      });
    } catch (err) {
      this.#log.warn('raw boot capture failed', { error: describe(err) });
    } finally {
      this.#rawCaptureRunning = false;
    }
  }

  /**
   * Apply the retention policy: `restic forget --keep-daily 3 --keep-weekly 2`.
   *
   * Never `--prune`. `forget` only unlinks snapshots; `prune` rewrites pack files, which costs
   * upload against the very allowance the run just paced itself against.
   */
  async #runRetention(machineId: string, env: Record<string, string>): Promise<void> {
    const machine = this.#machines.get(machineId);
    if (machine === undefined) return;
    const host = machine.executor.kind === 'mounted' ? machine.executor.snapshotHost : undefined;
    // Asked only when there are doubtful ones; if the listing fails, all remembered ids count.
    const listed =
      shadowCopy.countDoubtful(machine, undefined) > 0
        ? await this.listRestorePoints(machineId).catch(() => undefined)
        : undefined;
    if (this.#shutdownAbort.signal.aborted) return;
    const args = coreRestic.buildForgetArgs({
      retention: shadowCopy.retentionWithDamaged(
        machine.retention,
        shadowCopy.countDoubtful(machine, listed?.map((p) => p.id)),
      ),
      ...(host !== undefined ? { host } : {}),
    });

    let result = await this.#runResticCommand(machineId, env, args, 'retention');

    // A stale exclusive lock is the ONE retention failure that recovers itself, and it was invisible
    // for a fortnight because nothing here looked at the exit code. Found live 2026-09-07: every
    // `restic forget` on the Linux box since 2026-08-24 had exited 11 — `repository is already
    // locked by PID 37429`, a process that died 35 minutes after that machine last booted — so
    // retention had NEVER once succeeded and its ten restore points were an accident of nothing ever
    // running, not a policy outcome.
    //
    // The existing `restic unlock` remedy could not fire for this: it is gated on the BACKUP's
    // outcome, and the backup succeeds — it takes a shared lock. Only `forget` needs the exclusive
    // one. Never `--remove-all`, for the reason documented at the other unlock site: it would remove
    // a live writer's lock too.
    if (result?.code === coreRestic.RESTIC_EXIT.repoLocked) {
      this.#log.info('machine backup retention hit a repository lock — clearing it and retrying once', {
        machineId,
      });
      await this.#runResticCommand(machineId, env, coreRestic.buildUnlockArgs(), 'unlock-for-retention');
      result = await this.#runResticCommand(machineId, env, args, 'retention-retry');
    }

    // Persisted, not merely logged. Retention is the only thing that decides which days a user can
    // go back to, so "it has not worked for two weeks" has to be a fact the GUI can show — the same
    // reason a quota refusal lives in `hold` and on disk rather than in a progress frame.
    await this.#machines.recordRetention(machineId, {
      at: new Date().toISOString(),
      ok: result?.code === 0,
      message:
        result?.code === 0
          ? 'Old restore points pruned.'
          : `Could not apply the retention policy${result?.code !== undefined && result.code !== null ? ` (restic exit ${String(result.code)})` : ''}. Old restore points are still there; nothing has been lost.`,
    });
    this.#statusDirty();
  }

  /**
   * Run one short restic command, log what happened, and never let it fail the run that owns it.
   *
   * @returns the capture when the command actually ran, `undefined` when it could not be spawned —
   * so a caller can branch on the exit code. It used to return `void`, which is precisely why a
   * fortnight of exit-11 retention failures went unnoticed: swallowing the outcome and swallowing
   * the *failure* are different things, and only the second one is wanted here.
   */
  async #runResticCommand(
    machineId: string,
    env: Record<string, string>,
    args: string[],
    what: string,
  ): Promise<ResticCapture | undefined> {
    try {
      const result = await captureRestic({ binary: this.#resticBinary(), args, env });
      if (result.code === 0) {
        this.#log.info(`machine backup ${what} finished`, { machineId });
        return result;
      }
      this.#log.warn(`machine backup ${what} failed`, {
        machineId,
        exitCode: result.code,
        detail: firstLine(result.stderr),
      });
      return result;
    } catch (err) {
      this.#log.warn(`machine backup ${what} could not run`, { machineId, error: describe(err) });
      return undefined;
    }
  }

  /** The complete child environment for one machine's restic invocations. */
  async #resticEnv(machine: MachineBackup): Promise<Record<string, string>> {
    const cacheDir = defaultResticCacheDir(this.#env);
    const rclonePath = this.#settings.device().rclonePath;
    return coreRestic.buildResticEnv({
      repoPath: machine.repoPath,
      passwordFile: resticPasswordFile(this.#paths.root),
      // restic's `rclone:` backend spawns rclone as its own child, inheriting this environment —
      // which is why the bridge remote can be handed over as `RCLONE_CONFIG_*` with no rclone.conf
      // anywhere, exactly as every other rclone invocation in this codebase does it (ADR-0002/3).
      bridge: await this.#baseRemoteInput(),
      base: this.#env,
      ...(cacheDir !== undefined ? { cacheDir } : {}),
      ...(rclonePath !== undefined && rclonePath !== '' ? { rclonePath } : {}),
    });
  }

  #resticBinary(): string {
    return resolveResticBinary(this.#settings.device(), this.#env);
  }

  // ── the metered-connection gate (ADR-0020) ─────────────────────────────────────────────────────

  /**
   * The connection's cost, from cache unless `fresh`, folded into the persisted gate state.
   *
   * The probe starts PowerShell on Windows (about a second), so the minute tick reads the cache and
   * only a run START (and the 60 s brake tick, via the cache's own TTL) pays for a new reading.
   */
  async #networkReading(fresh = false): Promise<coreNetwork.NetworkCost> {
    const now = Date.now();
    if (!fresh && this.#netCost !== undefined && now - this.#netCostAt < NETWORK_COST_TTL_MS) return this.#netCost;
    // One probe at a time: concurrent reads (status polls, the start gate, the brake tick) would each
    // start a PowerShell and could finish out of order, an older "unlimited" overwriting a newer "metered".
    this.#netInFlight ??= this.#netProbe.read().finally(() => {
      this.#netInFlight = undefined;
    });
    const cost = await this.#netInFlight;
    const before = this.#netCost;
    this.#netCost = cost;
    this.#netCostAt = Date.now();
    if (before?.kind !== cost.kind) {
      this.#log.info('network cost changed', { kind: cost.kind, source: cost.source, network: cost.network });
    }
    const prev = this.#netGate.state;
    const next = observeNetwork(prev, cost, this.#netCostAt);
    if (needsPersist(prev, next)) {
      const failure = await this.#netGate.set(next);
      if (failure !== undefined) this.#log.warn('could not persist the network gate', { error: describe(failure) });
    } else {
      // Memory only: the one field that moved is a refreshed timestamp.
      this.#netGate.setMemory(next);
    }
    return cost;
  }

  async #networkGateDecision(fresh = false): Promise<GateDecision> {
    const cost = await this.#networkReading(fresh);
    return decideNetworkGate({ cost, state: this.#netGate.state, now: Date.now() });
  }

  /**
   * One look at a run in flight: has the connection turned metered, or the person's cap run out?
   * @returns true when the run was told to stop and the rest of the tick must be skipped.
   */
  async #meteredTick(machineId: string, active: ActiveMachineRun): Promise<boolean> {
    let decision: GateDecision;
    try {
      // Fresh, not cached: a laptop that joins a tether mid-run must stop within one poll, not
      // after the 5-minute cache — that window is gigabytes at bridge speed on somebody's data plan.
      decision = await this.#networkGateDecision(true);
    } catch (err) {
      // The probe cannot throw, but a persistence hiccup must not take the brake tick down with it.
      this.#log.warn('network gate tick failed', { machineId, error: describe(err) });
      return false;
    }
    // Re-read: the probe was awaited and the run may have settled, been stopped or been frozen.
    if (this.#machineRuns.get(machineId) !== active || active.brakeCause !== undefined) return false;
    if (active.suspended !== undefined || active.run.stopRequested() !== undefined) return false;

    if (decision.kind === 'hold') {
      active.meteredStop = 'metered';
      this.#log.info('machine backup stopped: the connection is metered', { machineId, network: decision.hold.network });
      active.run.stop('paused');
      return true;
    }
    // The cap belongs to the allowance and exists only while the link is metered: once the laptop is
    // on home Wi-Fi `decision.viaAllowance` is false and nothing is limited. It is read from the
    // CURRENT allowance each time, so a later "no limit" is honoured by a run already going.
    if (decision.viaAllowance && decision.capBytes !== undefined) {
      const used = this.#uploadStatus().usedBytes;
      // Baseline on first sight, and again if the quota window rolled (used went DOWN): spend before
      // that is forgotten, which errs towards letting the run go on rather than stopping it for nothing.
      if (active.meteredStartUsedBytes === undefined || used < active.meteredStartUsedBytes) {
        active.meteredStartUsedBytes = used;
      }
      if (used - active.meteredStartUsedBytes >= decision.capBytes) {
        active.meteredStop = 'cap';
        this.#log.info('machine backup stopped: the metered-connection cap is spent', { machineId, capBytes: decision.capBytes });
        await this.#netGate.set(endAllowanceAfterCap(this.#netGate.state, Date.now()));
        active.run.stop('paused');
        return true;
      }
    }
    return false;
  }

  /** `network.status`: what the daemon knows about the connection and what the person decided. */
  async networkStatus(): Promise<NetworkGateInfo> {
    const cost = await this.#networkReading();
    return gateInfo(cost, this.#netGate.state, Date.now());
  }

  /** `network.decide`: the person's answer to "this connection is metered". */
  async networkDecide(choice: GateChoice, capBytes?: number, expectedNetwork?: string): Promise<NetworkGateInfo> {
    const cost = await this.#networkReading(true);
    const now = Date.now();
    // "This network is unlimited" binds to a NAME; the person agreed to the one on the screen. If the
    // machine roamed since, trusting whatever it is on now would be trusting a stranger.
    if (
      choice === 'trust-network' &&
      expectedNetwork !== undefined &&
      expectedNetwork.normalize('NFKC').toLowerCase() !== (cost.network ?? '').normalize('NFKC').toLowerCase()
    ) {
      throw new ControlError('conflict', 'The connection changed while the question was open. Please decide again.');
    }
    let next: NetworkGateState;
    try {
      next = applyGateChoice(this.#netGate.state, { choice, capBytes }, now, cost.network);
    } catch (err) {
      if (err instanceof NetworkChoiceError) throw new ControlError('bad_request', err.message);
      throw err;
    }
    const failure = await this.#netGate.set(next);
    if (failure !== undefined) {
      // The answer holds in memory for this daemon's life; say so rather than pretend it is durable.
      this.#log.warn('could not persist the network choice', { error: describe(failure) });
    }
    // `trust-network` changes what the probe says, so read again before answering.
    const after = choice === 'trust-network' ? await this.#networkReading(true) : cost;
    this.#activity.add({
      level: 'info',
      message:
        choice === 'allow'
          ? `Backups may use the metered connection${capBytes !== undefined ? ` (up to ${gib(capBytes)})` : ''} for 12 hours.`
          : choice === 'wait'
            ? 'Backups keep waiting for an unlimited connection; the question comes back in 24 hours.'
            : `"${cost.network ?? 'This network'}" is remembered as an unlimited connection.`,
    });
    // A machine refused for the metered link would otherwise sit out its 5-minute retry.
    if (choice !== 'wait') {
      for (const machine of this.#machines.list()) {
        const state = this.#machineState.get(machine.id);
        if (state?.hold?.kind === 'metered') {
          delete state.pausedUntil;
          this.#setMachineHold(machine.id, undefined);
        }
      }
      void this.#machineTick();
    }
    this.#statusDirty();
    return gateInfo(after, this.#netGate.state, Date.now());
  }

  /**
   * Refuse to start work that is certain to fail, with the reason a client can act on.
   *
   * Deliberately says nothing about `rclone rcd`: restic spawns its **own** rclone child, so the
   * daemon's long-lived rc process being down has no bearing on whether a backup can run.
   */
  #assertBackupRunnable(): void {
    const condition = this.#bridge.condition;
    if (condition === 'logged-out') {
      throw new ControlError('logged_out', 'not logged in to Scramble Cloud');
    }
    // `saturated` is a working state, not a fault — the bridge is busy moving data and too loaded
    // to answer a health probe (ADR-0011). `status()` reports it healthy, so refusing here would
    // reject a backup with "the bridge is not running" on a dashboard that says it is.
    if (condition !== 'healthy' && condition !== 'starting' && condition !== 'saturated') {
      throw new ControlError('bridge_down', bridgeUnavailableMessage(condition));
    }
  }

  /**
   * Record why a machine will not start, and produce the error to throw.
   *
   * Both, always: the caller of `backup.now` needs an answer, and the *scheduler* has no caller at
   * all — so a refusal that only travelled as an exception would leave the card saying nothing
   * while the daemon silently declined every minute.
   */
  #refuseMachine(machine: MachineBackup, hold: MachineBackupHold, code: ControlErrorCode): ControlError {
    const state = this.#machineStateFor(machine.id);
    // A hold with no clock of its own would otherwise be re-derived every tick, one
    // `scramble-cli info` at a time.
    state.pausedUntil = hold.kind === 'waiting-for-quota' ? hold.until : Date.now() + RESUME_AFTER_STOP_MS;
    this.#setMachineHold(machine.id, hold);
    return new ControlError(code, holdMessage(hold));
  }

  #setMachineHold(machineId: string, hold: MachineBackupHold | undefined): void {
    const state = this.#machineStateFor(machineId);
    const before = state.hold;
    if (hold === undefined) delete state.hold;
    else state.hold = hold;
    // Only on a change: the scheduler re-derives the same refusal every minute, and an activity
    // line per tick would bury everything else in the feed.
    if (hold !== undefined && before?.kind !== hold.kind) {
      this.#activity.add({
        level: hold.kind === 'error' ? 'error' : 'info',
        vaultId: machineId,
        message: `Machine backup "${this.#machines.get(machineId)?.displayName ?? machineId}": ${holdMessage(hold)}`,
      });
    }
    this.#statusDirty();
  }

  /**
   * Add what a run spent — up to now, when it is being suspended; in all, when it has ended — to the
   * machine's per-window counter.
   *
   * Two measures, whichever is larger. `data_added_packed` is the exact figure but exists **only**
   * for a run that completed — a braked or stopped one prints no summary, and those are precisely
   * the runs whose spending must be remembered. So the fallback is how far the account's own
   * remaining fell while the run was in flight, the same yardstick the in-run brake uses; it
   * over-counts when a vault sync uploads alongside, which is the safe direction for a budget.
   *
   * @returns the counter to persist, or `undefined` when this run moved nothing measurable — in
   * which case the stored one must be left exactly as it is rather than overwritten with a zero.
   */
  #chargeMachineWindow(
    machineId: string,
    state: MachineRunState,
    active: ActiveMachineRun,
    /** restic's own total for a run that completed; `undefined` for one that did not, or not yet. */
    uploadedBytes: number | undefined,
  ): MachineWindowSpend | undefined {
    const observed = observedWindowSpend(active.window, active.lowestRemainingBytes);
    // A run that lived through a reset is charged what it spent in the window it ended in, and that
    // is `observed` alone: restic's summary is the whole run's total, and charging yesterday's bytes
    // to today would take them out of today's budget.
    // (`observed` is sampled once a poll, so the bytes between the reset and the first reading after
    // it are not in it — at most one poll's worth, on the side of the machine.)
    //
    // The same holds for a run that was suspended along the way: everything up to its last
    // suspension is already on the counter, and the summary would add it a second time.
    // (Same imprecision, same side: a run that ends before the first poll after its wake has no
    // reading of its own, so up to one poll's worth of upload goes uncharged.)
    const spent =
      active.rolled === true || active.chargedInParts === true
        ? observed
        : Math.max(observed, uploadedBytes ?? 0);
    if (spent <= 0) return undefined;
    // The run's OWN window, not whatever the clock says now: settling reads `#uploadStatus()` at a
    // moment the account figure may have gone stale, and a reset time guessed by the local ledger
    // could differ from the server's by hours — enough for the next start gate to mistake it for a
    // different window and hand the machine its budget again.
    //
    // Carried from `currentWindowSpend`, so a first run after a restart adds to what the previous
    // daemon already charged instead of starting the window's tally over.
    const carried = currentWindowSpend(state, this.#machines.get(machineId) ?? {});
    const next = chargeWindowSpend(carried, {
      bytes: spent,
      resetAt: active.window.resetAt,
      now: Date.now(),
    });
    state.windowSpend = next;
    return next;
  }

  #machineStateFor(machineId: string): MachineRunState {
    const existing = this.#machineState.get(machineId);
    if (existing !== undefined) return existing;
    const created: MachineRunState = { failures: 0 };
    this.#machineState.set(machineId, created);
    return created;
  }

  #forgetMachine(machineId: string): void {
    this.#machineState.delete(machineId);
    this.#machineProgress.delete(machineId);
    this.#machineScanTotals.delete(machineId);
    this.#machineSnapshots.delete(machineId);
  }

  /** Core's `MachineBackup` → the wire shape, minus the runtime half. Arrays are copied so a
   *  client's response can never alias the live settings document. */
  #machineInfo(machine: MachineBackup): MachineBackupInfo {
    return {
      id: machine.id,
      displayName: machine.displayName,
      os: machine.os,
      repoPath: machine.repoPath,
      sourcePaths: [...machine.sourcePaths],
      excludes: [...machine.excludes],
      enabled: machine.enabled,
      dailyBudgetBytes: machine.dailyBudgetBytes,
      reserveBytes: machine.reserveBytes,
      ...(machine.burstWindowMinutes !== undefined ? { burstWindowMinutes: machine.burstWindowMinutes } : {}),
      ...(machine.burstReserveBytes !== undefined ? { burstReserveBytes: machine.burstReserveBytes } : {}),
      retention: { ...machine.retention },
      executor: machine.executor,
      createdAt: machine.createdAt,
      updatedAt: machine.updatedAt,
    };
  }

  // ── DaemonPorts: conflicts ─────────────────────────────────────────────────

  listConflicts(vaultId?: string): SyncConflict[] {
    return this.#conflicts.list(vaultId).map(mapConflict);
  }

  async resolveConflict(
    vaultId: string,
    pairId: string,
    path: string,
    keep: 'local' | 'remote',
  ): Promise<void> {
    await this.#conflicts.resolve(vaultId, pairId, path, keep);
    this.#activity.add({
      level: 'info',
      vaultId,
      pairId,
      message: `Conflict on ${path} resolved — kept the ${keep} version`,
    });
    this.#statusDirty();
  }

  // ── DaemonPorts: settings ──────────────────────────────────────────────────

  getSettings(): { device: unknown; global: unknown } {
    return {
      device: stripSecrets(this.#settings.device()),
      global: stripSecrets(this.#settings.global()),
    };
  }

  async patchSettings(patch: DeviceSettingsPatch): Promise<{ ok: true; restartRequired?: string[] }> {
    // The two binary paths that are handed to LONG-LIVED children at boot: `rclone rcd` and both
    // `SyncEngine`s take `rclonePath` as a construction option (rclone reads its environment once,
    // at exec — ADR-0010), and `BridgeSupervisor` is spawned from `scrambleCliPath`. Changing
    // either persists immediately but only takes hold on the next start, so the caller is TOLD
    // rather than left to assume. `resticPath` is deliberately absent: restic is a one-shot spawned
    // per run, and `#refreshResticBinary()` below makes the next run use the new path — a setting
    // whose whole purpose is to fix "restic could not be started" must not itself need a restart.
    const restartRequired: string[] = [];
    if (patch.rclonePath !== undefined && normalisedPath(patch.rclonePath) !== this.#settings.device().rclonePath) {
      restartRequired.push('rclonePath');
    }
    if (
      patch.scrambleCliPath !== undefined &&
      normalisedPath(patch.scrambleCliPath) !== this.#settings.device().scrambleCliPath
    ) {
      restartRequired.push('scrambleCliPath');
    }
    await this.#settings.updateDevice((draft) => {
      if (patch.deviceName !== undefined) draft.deviceName = patch.deviceName;
      if (patch.autoSyncEnabled !== undefined) draft.autoSyncEnabled = patch.autoSyncEnabled;
      if (patch.launchAtLogin !== undefined) draft.launchAtLogin = patch.launchAtLogin;
      if (patch.bandwidthKiBps !== undefined) {
        if (patch.bandwidthKiBps === null || patch.bandwidthKiBps <= 0) delete draft.bandwidthKiBps;
        else draft.bandwidthKiBps = patch.bandwidthKiBps;
      }
      if (patch.quotaCeilingFraction !== undefined) {
        // Clamped on write as well as on read (`#ceilingFraction`). The wire validator already
        // rejects out-of-range values, but a future caller reaching `patchSettings` directly must
        // not be able to persist a `0` that would make every planned run refuse itself forever.
        draft.quotaCeilingFraction = Math.min(1, Math.max(0.05, patch.quotaCeilingFraction));
      }
      // `null`/`''` means "resolve via PATH", which is the ABSENCE of the field — the same shape
      // `absolutePathOrDrop` produces at load time, so a cleared path stays cleared across a
      // restart instead of round-tripping back as an empty string the resolvers then have to
      // special-case.
      applyBinaryPath(draft, 'rclonePath', patch.rclonePath);
      applyBinaryPath(draft, 'scrambleCliPath', patch.scrambleCliPath);
      applyBinaryPath(draft, 'resticPath', patch.resticPath);
    });
    if (patch.resticPath !== undefined) this.#refreshResticBinary();
    if (this.#settings.device().autoSyncEnabled) {
      this.#scheduler.start();
      this.#directScheduler.start();
      this.#startEventSync();
      this.#startMachineScheduler();
    } else {
      this.#scheduler.stop();
      this.#directScheduler.stop();
      this.#stopEventSync();
      // Same switch, deliberately: "do things on your own" is one intent, and a machine that kept
      // seeding after the user turned automation off would be spending the day's allowance behind
      // a dashboard that says nothing runs unattended. A run already in flight is left alone —
      // stopping it is what the per-machine pause switch is for.
      this.#stopMachineScheduler();
    }
    this.#statusDirty();
    return { ok: true, ...(restartRequired.length > 0 ? { restartRequired } : {}) };
  }

  /**
   * Point the runner at the restic binary the settings now name.
   *
   * `ResticRunner` captures its `binary` at construction, so without this the field would persist,
   * `settings.get` would show it, and every run would still spawn the old (usually unresolvable)
   * path until the daemon restarted — an accepted-but-ignored write wearing a different hat. Safe
   * mid-run: a run in flight owns an already-spawned child, not this object.
   */
  #refreshResticBinary(): void {
    this.#restic = new coreRestic.ResticRunner({ binary: this.#resticBinary() });
  }

  // ── DaemonPorts: browsing & diagnostics ────────────────────────────────────

  async listDirectory(path: string): Promise<FsListResult> {
    return listDirectory(path);
  }

  async listRoots(): Promise<FsEntry[]> {
    return listRoots();
  }

  listActivity(vaultId?: string, limit?: number): ActivityEntry[] {
    return this.#activity.list(vaultId, limit);
  }

  /**
   * Measure this device's own bridge throughput (`features/Geek-Mode-Speed-Test`).
   *
   * Refuses while any sync job is running: the probe would compete with real work for the single
   * bridge (ADR-0011 — one bridge per state dir, and its CPU is the ceiling), which both slows the
   * user's actual sync and produces a number that measures contention rather than capacity. A
   * measurement taken under unstated load is exactly the kind of misleading figure this feature is
   * built not to produce.
   */
  async runSpeedTest(probeBytes?: number): Promise<coreDiag.SpeedTestReport> {
    if (this.#speedTestAt !== undefined) {
      const waited = Date.now() - this.#speedTestAt;
      if (waited < SPEEDTEST_COOLDOWN_MS) {
        // Server-side backstop for "explicit user action only, never on a schedule". The disabled
        // button in the GUI is a courtesy; this is the actual guarantee, because every run spends
        // real upload quota and a scripted caller could otherwise loop it at full bridge speed.
        throw new ControlError(
          'busy',
          `a speed test ran ${String(Math.round(waited / 1000))}s ago — each run spends real upload ` +
            `quota, so wait ${String(Math.ceil((SPEEDTEST_COOLDOWN_MS - waited) / 1000))}s`,
        );
      }
    }
    if (this.#engine.jobs().length > 0) {
      throw new ControlError(
        'busy',
        'a sync is running — wait for it to finish, or the speed test would measure contention ' +
          'rather than capacity',
      );
    }
    this.#speedTestAt = Date.now();
    if (!this.#bridge.status().healthy) {
      throw new ControlError('bridge_down', bridgeUnavailableMessage(this.#bridge.condition));
    }
    const password = await this.#secrets.get(coreTransport.BRIDGE_SECRET_REF);
    if (password === null || password.length === 0) {
      throw new ControlError('bridge_down', 'no Scramble bridge password is stored on this device');
    }
    // Deliberately the PRIMARY bridge, never the farm proxy: the farm fans reads across N bridges,
    // so measuring through it would report aggregate farm throughput, not this machine's per-bridge
    // ceiling — and the ceiling is the number that predicts sync speed.
    const probe = clampSpeedProbe(probeBytes);
    this.#log.info('running a bridge speed test', { probeBytes: probe });
    const samples = await coreDiag.measureBridge(
      { url: this.#bridge.url, user: coreTransport.DEFAULT_BRIDGE_USER, password },
      { probeBytes: probe },
    );
    // Re-checked AFTER the run: the entry guard above cannot prevent the scheduler — which ticks on
    // its own timer and holds the engine directly, bypassing the control handler's mutation queue —
    // from starting a job mid-measurement. That does not risk data (one bridge process serving
    // concurrent requests is normal, supported use; ADR-0011's hazard is two bridge *processes*),
    // but it does silently degrade the numbers, so say so rather than presenting them as capacity.
    const contended = this.#engine.jobs().length > 0;
    this.#activity.add({
      level: 'info',
      message:
        `Speed test: ${samples.map((s) => `${s.leg} ${describeSample(s)}`).join(', ')}` +
        (contended ? ' (a sync started mid-test — numbers reflect contention)' : ''),
    });
    return {
      at: new Date().toISOString(),
      probeBytes: probe,
      samples,
      ...(contended ? { contended: true } : {}),
    };
  }

  async restartBridge(): Promise<BridgeInfo> {
    await this.#bridge.restart();
    try {
      await this.#bridge.waitUntilHealthy(BRIDGE_READY_MS);
      await this.applyRemotes(true);
    } catch (err) {
      this.#log.warn('bridge did not become healthy after a restart', { error: describe(err) });
    }
    this.#statusDirty();
    return mapBridge(this.#bridge.status());
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

async function openSecretStore(
  paths: ConfigPaths,
  config: DaemonConfig,
  log: Logger,
): Promise<SecretStore> {
  const backend = defaultBackend();
  if (backend !== 'encrypted-file') {
    log.info('using the OS keychain for secrets', { backend });
    return createSecretStore({ backend });
  }
  const passphrase = resolveKeystorePassphrase();
  if (passphrase === undefined) {
    throw new Error(
      'No keystore passphrase available. Provide it as a systemd credential ' +
        '(LoadCredentialEncrypted=keystore-pass:…) or in $SCRAMBLESYNC_KEYSTORE_PASSPHRASE.',
    );
  }
  log.info('using the encrypted-file keystore', { path: paths.keystore });
  return createSecretStore({
    backend,
    encryptedFile: {
      path: paths.keystore,
      passphrase,
      // Off by default on purpose: an unexpectedly missing keystore (wrong --config-dir, a share
      // that failed to mount) must fail loudly rather than start a daemon with zero secrets.
      ...(config.bootstrapKeystore ? { createIfMissing: true } : {}),
    },
  });
}

/**
 * The bridge's basic-auth password is generated by the daemon, not chosen by a human: it is a
 * loopback credential nobody ever types, and `scramble-cli webdav` takes it through
 * `SCRAMBLE_WEBDAV_PASSWORD`, so there is no reason for it to be weak or for the user to see it.
 */
async function ensureBridgePassword(secrets: SecretStore, log: Logger): Promise<string> {
  const existing = await secrets.get(coreTransport.BRIDGE_SECRET_REF);
  if (existing !== null && existing.length > 0) return existing;
  const generated = randomBytes(24).toString('base64url');
  await secrets.set(coreTransport.BRIDGE_SECRET_REF, generated);
  log.info('generated a new Scramble bridge password', { ref: coreTransport.BRIDGE_SECRET_REF.key });
  return generated;
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/** `SCRAMBLESYNC_DOWNLOAD_FARM_SIZE` — unset or non-positive means the farm is off (default). No
 * upper bound is enforced here; PERFORMANCE.md's per-device table is operator guidance, not a
 * hard-coded limit, since this is a manual opt-in for now (see the module doc on `#farm`). */
function parseFarmSize(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const size = Number(value);
  return Number.isInteger(size) && size > 0 ? size : undefined;
}

function clampSpeedProbe(requested: number | undefined): number {
  return coreDiag.clampProbeBytes(requested);
}

/** Which `DeviceSettings` fields name an external binary. One list, so the two helpers agree. */
type BinaryPathField = 'rclonePath' | 'scrambleCliPath' | 'resticPath';

/**
 * The STORED shape of a binary-path setting.
 *
 * `null` and `''` both mean "resolve it via `PATH`", and that state is the *absence* of the field —
 * exactly what the settings loader's `absolutePathOrDrop` produces for a blank one. Storing `''`
 * instead would round-trip through `device.json` as a path every resolver then has to special-case
 * (`x !== undefined && x !== ''`, which the composition root already writes four times).
 */
function normalisedPath(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Exported for tests: this is the half of `settings.set` that actually persists. */
export function applyBinaryPath(
  draft: DeviceSettings,
  field: BinaryPathField,
  value: string | null | undefined,
): void {
  if (value === undefined) return; // absent from the patch = leave it alone
  const next = normalisedPath(value);
  if (next === undefined) delete draft[field];
  else draft[field] = next;
}

/** One leg, for the activity feed. A failed leg says so — it never becomes "0 MB/s". */
function describeSample(sample: coreDiag.SpeedSample): string {
  if (!sample.ok || sample.bytesPerSecond === undefined) return 'failed';
  return `${(sample.bytesPerSecond / 1e6).toFixed(1)} MB/s${sample.tooShort ? ' (sample too short)' : ''}`;
}

/**
 * How loudly a finished job should be logged.
 *
 * Three outcomes are deliberately not errors even though they are `ok: false`: a cancel is the
 * user's own doing, a quota wall is a clock, and a plan-required refusal is the safety net working.
 * Painting any of them red teaches the user to ignore the colour that is supposed to mean something
 * actually broke.
 */
function activityLevelFor(result: coreSync.SyncJobResult): 'info' | 'warn' | 'error' {
  if (result.ok) return 'info';
  switch (result.failure) {
    case 'cancelled':
      return 'info';
    case 'quota-plan-required':
    case 'quota-exceeded':
      return 'warn';
    default:
      return 'error';
  }
}

function labelForKind(kind: coreSync.SyncJobKind): string {
  switch (kind) {
    case 'sync':
      return 'Sync';
    case 'backup':
      return 'Backup';
    case 'resync':
      return 'Resync';
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Why a bridge-bound operation was refused, for a person. `upstream-down` must not read as a local
 * fault: the bridge is fine, Scramble's own API is answering 5xx, and a client that says "the
 * bridge is upstream-down" sends the user looking at their own machine.
 */
function bridgeUnavailableMessage(condition: coreTransport.BridgeCondition): string {
  return condition === 'upstream-down'
    ? 'Scramble Cloud is not answering right now — nothing is wrong on this device, try again once it is back (scheduled syncs and backups resume by themselves)'
    : `the Scramble bridge is ${condition}`;
}

/** How long a connection reading is trusted. A run start and a change of network read fresh anyway. */
const NETWORK_COST_TTL_MS = 5 * 60 * 1000;

/**
 * Run one FIXED command and return its stdout. Used only by the network-cost probe and the
 * shadow-copy check: the file and the arguments come from constants in `@lowscramble/core` (plus two
 * timestamps for the latter), never from a network name or a setting.
 */
function runFixedCommand(
  file: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024, encoding: 'utf8', ...(signal !== undefined ? { signal } : {}) },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      },
    );
  });
}

/**
 * One sentence for a machine's hold, written for a person.
 *
 * The same text is used for the activity line and for the error a refused `backup.now` returns, so
 * the feed and the toast can never say two different things about one refusal.
 */
function holdMessage(hold: MachineBackupHold): string {
  switch (hold.kind) {
    case 'paused':
      return 'Paused. Everything already uploaded is kept — turning it back on continues from here.';
    case 'waiting-for-quota':
      return hold.cause === 'reserve-reached'
        ? "Today's upload allowance is down to the reserve, so this waits for the window to reopen. " +
            'Nothing uploaded is lost.'
        : "Today's upload allowance for this machine is spent. It continues when the window reopens.";
    case 'quota-unreadable':
      return hold.message;
    case 'metered':
      return hold.needsDecision
        ? 'No unlimited connection for two days. Back up over this one anyway, or keep waiting?'
        : `The connection${hold.network !== undefined ? ` "${hold.network}"` : ''} is metered, so nothing is uploaded. ` +
          'The backup continues by itself on an unlimited connection.';
    case 'error':
      return hold.message;
    default: {
      const exhaustive: never = hold;
      void exhaustive;
      return 'This machine is not backing up.';
    }
  }
}

/** Bytes as whole GiB, for a message a person reads. Never used for a decision. */
function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

/**
 * restic's first line of stderr, bounded and flattened.
 *
 * Returns `''` rather than `undefined` on purpose: `exactOptionalPropertyTypes` forbids passing an
 * explicit `undefined` into an optional field, and `classifyResticExit` already treats an empty
 * detail as "no detail".
 */
/**
 * Is `path` a DIRECT child of `parent`, in restic's own snapshot-path form?
 *
 * `restic ls <snapshot> <dir>` emits every ancestor node on the way down to the requested directory
 * as well as its contents (`/C`, `/C/Users`, `/C/Users/you`, … then the children) — verified live.
 * A browser that rendered all of them would show the user's own path prefix as a pile of sibling
 * folders. `parent` of `''`/`'/'` means the snapshot root, whose children are the single-segment
 * entries.
 */
function isDirectChildOf(path: string, parent: string): boolean {
  const base = parent === '' || parent === '/' ? '' : parent.replace(/\/+$/, '');
  if (!path.startsWith(`${base}/`)) return false;
  const rest = path.slice(base.length + 1);
  return rest.length > 0 && !rest.includes('/');
}

/**
 * Run one short, read-only informational command and capture its output.
 *
 * Deliberately separate from `captureRestic`: that one builds a restic environment carrying the
 * obscured bridge password, and none of these commands has any business being handed it. This one
 * passes the ambient environment and nothing else.
 *
 * Never rejects — a missing binary, a non-zero exit and a timeout all come back as a result the
 * caller records. Nothing here may take down a backup.
 */
async function captureCommand(
  argv: readonly string[],
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const [binary, ...args] = argv;
  if (binary === undefined) return { code: null, stdout: '', stderr: 'empty argv' };
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: { code: number | null; stdout: string; stderr: string }): void => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    let stdout = '';
    let stderr = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      done({ code: null, stdout: '', stderr: describe(err) });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      done({ code: null, stdout, stderr: `timed out after ${String(timeoutMs)}ms` });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => {
      stdout += c;
    });
    child.stderr?.on('data', (c: string) => {
      stderr += c;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      done({ code: null, stdout, stderr: describe(err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
  });
}

/**
 * Stream one read-only command's BINARY stdout into a file, hashing as it goes.
 *
 * Exists because `captureCommand` decodes to a string, which would corrupt a disk image. Refuses a
 * short or long read — the caller asked for exactly `expectedBytes`, and "close enough" is how a
 * truncated partition ends up looking like a backup. Never rejects; failure is `{ error }`.
 */
async function captureRawToFile(
  argv: readonly string[],
  dest: string,
  expectedBytes: number,
  timeoutMs: number,
): Promise<{ bytes: number; sha256: string; error?: string }> {
  const [binary, ...args] = argv;
  const fail = (error: string): { bytes: number; sha256: string; error: string } => ({ bytes: 0, sha256: '', error });
  if (binary === undefined) return fail('empty argv');
  return new Promise((resolve) => {
    let settled = false;
    const hash = rawBoot.newSha256();
    let bytes = 0;
    let stderr = '';
    let child: ReturnType<typeof spawn>;
    const out = createWriteStream(dest, { mode: 0o600 });
    const done = (r: { bytes: number; sha256: string; error?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // The stream's own verdict wins over ours: a last chunk that fails to flush (ENOSPC, EIO)
      // must not be reported as a capture whose hash matches bytes that never reached the disk.
      out.once('error', () => undefined);
      out.end((err?: Error | null) => {
        if (r.error !== undefined) return resolve(r);
        if (err) return resolve(fail(describe(err)));
        if (out.bytesWritten !== expectedBytes) {
          return resolve(fail(`wrote ${String(out.bytesWritten)} bytes, expected ${String(expectedBytes)}`));
        }
        resolve(r);
      });
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      done(fail(`timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);
    timer.unref?.();
    try {
      child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      done(fail(describe(err)));
      return;
    }
    out.on('error', (err) => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      done(fail(describe(err)));
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      hash.update(chunk);
      if (!out.write(chunk)) {
        child.stdout?.pause();
        out.once('drain', () => child.stdout?.resume());
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (c: string) => {
      if (stderr.length < 2000) stderr += c;
    });
    child.on('error', (err) => done(fail(describe(err))));
    child.on('close', (code) => {
      if (code !== 0) return done(fail(firstLine(stderr) || `exit ${String(code ?? 'signal')}`));
      if (bytes !== expectedBytes) return done(fail(`short or long read: got ${String(bytes)} bytes, expected ${String(expectedBytes)}`));
      done({ bytes, sha256: hash.digest('hex') });
    });
  });
}

/**
 * Do these two OS paths name the same place, or does one contain the other?
 *
 * Component-wise, never a string prefix: `C:\data2` must not read as inside `C:\data`. Compared
 * case-insensitively on Windows and macOS, where the filesystem itself is.
 */
function pathsOverlap(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const r = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
  };
  const x = norm(a);
  const y = norm(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/** `/C/Users/you` → `/C/Users`; the snapshot root has no parent. */
function parentSnapshotPath(path: string): string | undefined {
  if (path === '' || path === '/') return undefined;
  const trimmed = path.replace(/\/+$/, '');
  const cut = trimmed.lastIndexOf('/');
  if (cut <= 0) return '/';
  return trimmed.slice(0, cut);
}

function firstLine(text: string): string {
  const line = text.split('\n').find((candidate) => candidate.trim().length > 0) ?? '';
  const flat = line.replace(/\s+/g, ' ').trim();
  return flat.length > 400 ? `${flat.slice(0, 400)}…` : flat;
}

/** A pair as the control API returns it: event commands redacted (write-only over the wire). */
function toPairInfo(pair: DirectFolderPair): DirectFolderPairInfo {
  const { events, ...rest } = pair;
  return events === undefined ? rest : { ...rest, events: coreDirectEvents.redactDirectPairEvents(events) };
}

/**
 * Adapt a `DirectFolderPair` into the `FolderPair` shape `SyncEngine.run()` (and `Scheduler`)
 * expect. `mode` passes through unchanged — a direct pair may be `'backup'` (the default) or
 * `'sync'` (two-way bisync), exactly like a vault pair. No `uploadPriority`: that field orders
 * folders against the single Scramble-account allowance, which does not exist here.
 */
function toFolderPair(pair: DirectFolderPair): FolderPair {
  return {
    id: pair.id,
    localPath: pair.localPath,
    remoteSubpath: pair.remoteSubpath,
    mode: pair.mode,
    enabled: pair.enabled,
    excludes: pair.excludes,
  };
}

/**
 * The direct scheduler's buckets: one per target, as before — plus, while event-triggered sync is
 * running, one single-pair bucket per EVENT-DRIVEN pair (it has a watcher or a hint session), at
 * that pair's safety interval (default 6 h) instead of the normal one.
 *
 * Same `vaultId` (= target id) for every bucket of a target, on purpose: that is what
 * `resolveTarget` and the job's progress key read, and `Scheduler` keys its per-pair state by
 * `pair.id`, never by bucket. A pair without an `events` block lands in the target's bucket with
 * exactly the interval it had before this existed. Exported for testing.
 */
export function directPlanBuckets(
  targets: readonly Pick<DirectTarget, 'id'>[],
  foldersOf: (targetId: string) => readonly DirectFolderPair[],
  intervalSeconds: number,
  /** True when the pair has an ARMED edge (watcher or hint session) right now. */
  isEventDriven: (pair: DirectFolderPair) => boolean,
): coreSync.ScheduledVault[] {
  const vaults: coreSync.ScheduledVault[] = [];
  for (const target of targets) {
    const plain: FolderPair[] = [];
    for (const pair of foldersOf(target.id)) {
      if (isEventDriven(pair)) {
        vaults.push({
          vaultId: target.id,
          intervalSeconds: coreDirectEvents.safetyIntervalSecOf(pair.events),
          pairs: [toFolderPair(pair)],
          unlocked: true,
        });
      } else {
        plain.push(toFolderPair(pair));
      }
    }
    vaults.push({
      vaultId: target.id,
      ...(intervalSeconds > 0 ? { intervalSeconds } : {}),
      pairs: plain,
      unlocked: true,
    });
  }
  return vaults;
}

/**
 * Whether a folder-pair edit invalidates the pair's bisync baseline.
 *
 * True when `remoteSubpath` changes (the baseline describes a different Path2) or `mode` changes
 * (to/from two-way `sync`). Either makes a reused baseline abort every later run as "retryable
 * without --resync", which the engine's own gate cannot detect from the marker file alone — so the
 * daemon drops the baseline on exactly these transitions. Exported for testing.
 */
export function baselineInvalidatedBy(
  before: FolderPair | undefined,
  after: FolderPair,
): boolean {
  if (before === undefined) return false;
  return before.remoteSubpath !== after.remoteSubpath || before.mode !== after.mode;
}

/**
 * Whether two exclude lists would produce the same transfer.
 *
 * Order-insensitive: rclone applies filters as a set, so reordering them changes nothing, and
 * treating a reorder as a change would throw away a valid hold for no reason. Exported for testing.
 */
export function sameExcludes(before: string[] | undefined, after: string[]): boolean {
  if (before === undefined) return after.length === 0;
  if (before.length !== after.length) return false;
  const a = [...before].sort();
  const b = [...after].sort();
  return a.every((value, index) => value === b[index]);
}

/**
 * Resolve `promise`, or `undefined` if it has not settled within `ms`.
 *
 * The abandoned promise keeps running — nothing here can cancel a blocked `fs` call — but it stops
 * being something a caller waits on, which is the whole point: a hung filesystem must not be able
 * to hold up work that merely wanted a nice-to-have from it.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Run a shutdown step; log and continue on failure. */
async function guard(log: Logger, what: string, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (err) {
    log.warn(`could not ${what}`, { error: describe(err) });
  }
}
