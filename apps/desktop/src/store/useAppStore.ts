import { machineIsRecoverable } from '@/lib/ipcGuards';
import type {
  ActivityEntry,
  DaemonStatus,
  DirectFolderPairStatus,
  FolderPairStatus,
  MachineBackupPhase,
  MachineBackupProgressInfo,
  RestoreProgressInfo,
  MachineBackupStatus,
  SyncConflict,
  SyncProgress,
  VaultStatus,
} from '@lowscramble/ipc';
import { create } from 'zustand';
import type {
  ConnectionStatus,
  DeviceCandidate,
  NavigateTarget,
  UpdateState,
} from '../../electron/bridge-api';
import { api, hasBridge } from '@/lib/api';
import { describeError, type DescribedError } from '@/lib/errors';
import { applyTheme, loadTheme, saveTheme, type ThemePref } from '@/lib/theme';

export type Route =
  /** Every device at a glance — the start page. Not tied to the device this window drives. */
  | 'home'
  | 'dashboard'
  | 'direct'
  | 'conflicts'
  | 'activity'
  | 'settings';

/** A folder pair is identified by (vault, pair) everywhere in the contract. */
export function pairKey(vaultId: string, pairId: string): string {
  return `${vaultId} ${pairId}`;
}

/**
 * Optimistic overrides, applied on top of the daemon's own `FolderPairStatus`.
 *
 * Only two things are safe to anticipate: flipping `enabled` (a pure config flag) and showing a
 * pair as `queued` the moment "Sync now" is accepted. Everything else — progress, conflicts,
 * last-sync — is reported by the daemon and never guessed. Each override is dropped as soon as the
 * daemon's own state agrees with it, or after `OVERRIDE_TTL_MS` if it never does.
 */
interface PairOverride {
  enabled?: boolean;
  queued?: boolean;
  at: number;
}

/**
 * The same idea for a machine backup, keyed by machine id.
 *
 * Its own map rather than a shared one keyed by `pairKey`: a machine has no vault and no pair, and
 * `pruneOverrides` reconciles against `status.vaults`, which a machine will never appear in.
 */
interface MachineOverride {
  enabled?: boolean;
  queued?: boolean;
  at: number;
}

const OVERRIDE_TTL_MS = 15_000;

export interface AppState {
  /** False until the first `refresh()` settles — distinguishes "loading" from "empty". */
  bootstrapped: boolean;
  connection: ConnectionStatus | undefined;
  status: DaemonStatus | undefined;
  statusError: DescribedError | undefined;
  refreshing: boolean;
  conflicts: SyncConflict[];
  conflictsError: DescribedError | undefined;
  activity: ActivityEntry[];
  /** Live per-pair progress, keyed by `pairKey`. */
  progress: Record<string, SyncProgress>;
  overrides: Record<string, PairOverride>;
  /** Live machine-backup progress, keyed by machine id. Transient — wiped on reconnect. */
  backupProgress: Record<string, MachineBackupProgressInfo>;
  /**
   * Live RESTORE progress, keyed by machine id. Same transience rules as {@link backupProgress}:
   * wiped on reconnect, deleted the moment a restore settles. What outlives it is
   * `MachineBackupStatus.lastRestore`, which the daemon carries in `status`.
   */
  restoreProgress: Record<string, RestoreProgressInfo>;
  /**
   * Derived upload-ish rate per machine, keyed by machine id — restic's own progress carries no
   * rate, only a cumulative `bytesDone`, so this is computed client-side from successive
   * `backup.progress` frames (see `#lastMachineSample` in the `backup.progress` handler). Same
   * transience as `backupProgress`: wiped on reconnect, deleted the moment a run settles.
   */
  backupSpeedBps: Record<string, number>;
  machineOverrides: Record<string, MachineOverride>;
  paused: boolean;
  route: Route;
  theme: ThemePref;
  /** Undefined until the first `onUpdateState` push or the initial `update.getState()` read. */
  updateState: UpdateState | undefined;
  /** Set when the tray or a remedy link asks a screen to open a specific dialog. */
  pendingAction: 'add-folder' | undefined;
  /**
   * The device entity the user picked, which is NOT always the daemon we are connected to: a
   * storage device (a NAS) is driven through a host daemon. Screens that browse the filesystem
   * read `activeDevice.via.rootPath` so a NAS device shows NAS folders rather than the host's
   * whole disk.
   */
  activeDevice: DeviceCandidate | undefined;

  setRoute(route: Route): void;
  setActiveDevice(device: DeviceCandidate | undefined): void;
  setTheme(theme: ThemePref): void;
  setPendingAction(action: 'add-folder' | undefined): void;

  refresh(): Promise<void>;
  refreshConflicts(): Promise<void>;
  refreshActivity(vaultId?: string): Promise<void>;
  setPaused(paused: boolean): Promise<void>;
  reconnect(): Promise<void>;

  /** Optimistically flag a pair as queued; cleared by the first progress event for it. */
  markQueued(vaultId: string, pairId: string): void;
  /** Optimistically flip a pair's enabled flag; reconciled by the next `status`. */
  markEnabled(vaultId: string, pairId: string, enabled: boolean): void;

  /** Same two anticipations for a machine backup — see {@link MachineOverride}. */
  markMachineQueued(machineId: string): void;
  /**
   * Take the anticipation back: the daemon refused to start the run.
   *
   * A refusal is a normal outcome here, not an edge case — the quota brake, a run already in
   * flight and an unreadable allowance figure all answer "no". Leaving the flag to expire on its
   * `OVERRIDE_TTL_MS` would pulse a "Starting…" machine for fifteen seconds after the daemon said
   * nothing was starting.
   */
  clearMachineQueued(machineId: string): void;
  markMachineEnabled(machineId: string, enabled: boolean): void;

  attach(): () => void;
}

function findPair(status: DaemonStatus, key: string): FolderPairStatus | undefined {
  for (const vault of status.vaults) {
    for (const pair of vault.folders) {
      if (pairKey(vault.id, pair.pairId) === key) return pair;
    }
  }
  return undefined;
}

function pruneOverrides(
  overrides: Record<string, PairOverride>,
  status: DaemonStatus | undefined,
): Record<string, PairOverride> {
  const now = Date.now();
  const next: Record<string, PairOverride> = {};
  for (const [key, override] of Object.entries(overrides)) {
    if (now - override.at > OVERRIDE_TTL_MS) continue;
    if (status !== undefined && override.enabled !== undefined) {
      const pair = findPair(status, key);
      // The daemon now agrees — the override has done its job.
      if (pair !== undefined && pair.enabled === override.enabled) continue;
    }
    next[key] = override;
  }
  return next;
}

function pruneMachineOverrides(
  overrides: Record<string, MachineOverride>,
  status: DaemonStatus | undefined,
): Record<string, MachineOverride> {
  const now = Date.now();
  const next: Record<string, MachineOverride> = {};
  for (const [machineId, override] of Object.entries(overrides)) {
    if (now - override.at > OVERRIDE_TTL_MS) continue;
    if (status !== undefined && override.enabled !== undefined) {
      const machine = status.machineBackups?.find((m) => m.id === machineId);
      if (machine !== undefined && machine.enabled === override.enabled) continue;
    }
    next[machineId] = override;
  }
  return next;
}

/**
 * Last `(bytesDone, at)` seen per machine, purely to derive {@link AppState.backupSpeedBps} —
 * restic's own progress frames carry no rate. Module-level rather than store state: it is an
 * implementation detail of one event handler, not something any screen reads directly, and putting
 * it in Zustand state would trigger a render on every sample even though only the derived rate
 * (already in state) is ever displayed.
 */
const lastMachineSample = new Map<string, { runId: string; bytesDone: number; at: number }>();

/** `bytesDone` only moves forward within one run; a rate outside that range is a sampling glitch. */
function backupSpeedFor(progress: MachineBackupProgressInfo, now: number): number | undefined {
  const prior = lastMachineSample.get(progress.machineId);
  lastMachineSample.set(progress.machineId, { runId: progress.runId, bytesDone: progress.bytesDone, at: now });
  if (prior === undefined || prior.runId !== progress.runId) return undefined;
  const elapsedMs = now - prior.at;
  const deltaBytes = progress.bytesDone - prior.bytesDone;
  if (elapsedMs <= 0 || deltaBytes < 0) return undefined;
  return (deltaBytes / elapsedMs) * 1000;
}

export const useAppStore = create<AppState>((set, get) => ({
  bootstrapped: false,
  connection: undefined,
  status: undefined,
  statusError: undefined,
  refreshing: false,
  conflicts: [],
  conflictsError: undefined,
  activity: [],
  progress: {},
  overrides: {},
  backupProgress: {},
  restoreProgress: {},
  backupSpeedBps: {},
  machineOverrides: {},
  paused: false,
  route: 'home',
  theme: loadTheme(),
  updateState: undefined,
  pendingAction: undefined,
  activeDevice: undefined,

  setRoute: (route) => set({ route }),

  setActiveDevice: (activeDevice) => set({ activeDevice }),

  setTheme: (theme) => {
    applyTheme(theme);
    saveTheme(theme);
    set({ theme });
  },

  setPendingAction: (pendingAction) => set({ pendingAction }),

  refresh: async () => {
    if (!hasBridge()) return;
    set({ refreshing: true });
    const [connection, statusRes, paused] = await Promise.all([
      api.connection.get(),
      api.status(),
      api.pause.get(),
    ]);

    if (statusRes.ok && statusRes.data !== undefined) {
      const status = statusRes.data;
      set((state) => ({
        connection,
        paused,
        status,
        statusError: undefined,
        overrides: pruneOverrides(state.overrides, status),
        machineOverrides: pruneMachineOverrides(state.machineOverrides, status),
        bootstrapped: true,
        refreshing: false,
      }));
      await Promise.all([get().refreshConflicts(), get().refreshActivity()]);
      return;
    }

    set({
      connection,
      paused,
      status: undefined,
      statusError: describeError(statusRes.error),
      bootstrapped: true,
      refreshing: false,
    });
  },

  refreshConflicts: async () => {
    if (!hasBridge()) return;
    const res = await api.conflicts();
    if (res.ok && res.data !== undefined) {
      set({ conflicts: res.data.conflicts, conflictsError: undefined });
    } else {
      set({ conflictsError: describeError(res.error) });
    }
  },

  refreshActivity: async (vaultId) => {
    if (!hasBridge()) return;
    const res = await api.activity(vaultId, 200);
    if (res.ok && res.data !== undefined) set({ activity: res.data.entries });
  },

  setPaused: async (paused) => {
    if (!hasBridge()) return;
    set({ paused });
    set({ paused: await api.pause.set(paused) });
  },

  reconnect: async () => {
    if (!hasBridge()) return;
    set({ refreshing: true });
    const connection = await api.connection.test();
    set({ connection });
    await get().refresh();
  },

  markQueued: (vaultId, pairId) =>
    set((state) => {
      const key = pairKey(vaultId, pairId);
      return {
        overrides: { ...state.overrides, [key]: { ...state.overrides[key], queued: true, at: Date.now() } },
      };
    }),

  markEnabled: (vaultId, pairId, enabled) =>
    set((state) => {
      const key = pairKey(vaultId, pairId);
      return {
        overrides: { ...state.overrides, [key]: { ...state.overrides[key], enabled, at: Date.now() } },
      };
    }),

  markMachineQueued: (machineId) =>
    set((state) => ({
      machineOverrides: {
        ...state.machineOverrides,
        [machineId]: { ...state.machineOverrides[machineId], queued: true, at: Date.now() },
      },
    })),

  clearMachineQueued: (machineId) =>
    set((state) => {
      const existing = state.machineOverrides[machineId];
      if (existing?.queued !== true) return state;
      const machineOverrides = { ...state.machineOverrides };
      // The enabled anticipation is a separate promise about a separate call — keep it.
      if (existing.enabled === undefined) delete machineOverrides[machineId];
      else machineOverrides[machineId] = { enabled: existing.enabled, at: existing.at };
      return { machineOverrides };
    }),

  markMachineEnabled: (machineId, enabled) =>
    set((state) => ({
      machineOverrides: {
        ...state.machineOverrides,
        [machineId]: { ...state.machineOverrides[machineId], enabled, at: Date.now() },
      },
    })),

  attach: () => {
    if (!hasBridge()) return () => undefined;

    // Read once for the initial paint, then follow the pushes — the first check runs at app
    // start, so a state change can land before any screen has mounted a listener.
    void api.update.getState().then((updateState) => set({ updateState }));
    const offUpdateState = api.onUpdateState((updateState) => set({ updateState }));

    const offEvent = api.onEvent((event) => {
      switch (event.type) {
        case 'sync.progress': {
          const key = pairKey(event.progress.vaultId, event.progress.pairId);
          set((state) => {
            const overrides = { ...state.overrides };
            const existing = overrides[key];
            // The daemon is now reporting on this pair — drop the optimistic "queued" flag.
            if (existing?.queued === true) {
              if (existing.enabled === undefined) delete overrides[key];
              else overrides[key] = { enabled: existing.enabled, at: existing.at };
            }
            return { progress: { ...state.progress, [key]: event.progress }, overrides };
          });
          break;
        }
        case 'backup.progress': {
          const machineId = event.progress.machineId;
          set((state) => {
            const machineOverrides = { ...state.machineOverrides };
            const existing = machineOverrides[machineId];
            // The daemon is now reporting on this machine — drop the optimistic "queued" flag.
            if (existing?.queued === true) {
              if (existing.enabled === undefined) delete machineOverrides[machineId];
              else machineOverrides[machineId] = { enabled: existing.enabled, at: existing.at };
            }
            /*
             * A settled run leaves the map, exactly as a settled sync job is `undefined` from
             * `engine.jobFor()`. The daemon drops its own cached frame in `#settleMachineRun` and
             * sends this terminal one to say so; keeping it here would leave the newest thing this
             * client knows about the machine reading `uploading` for ever, and a machine that has
             * stopped would render as still backing up — protection the UI does not have.
             *
             * Nothing durable is lost by deleting it: the outcome lives in `MachineBackupStatus`
             * (`lastRun`, `hold`, `protection`), which is the only source that survives the wipe
             * this map takes on every reconnect.
             */
            const backupProgress = { ...state.backupProgress };
            const backupSpeedBps = { ...state.backupSpeedBps };
            if (isActiveBackupPhase(event.progress.phase)) {
              backupProgress[machineId] = event.progress;
              const speed = backupSpeedFor(event.progress, Date.now());
              if (speed !== undefined) backupSpeedBps[machineId] = speed;
            } else {
              delete backupProgress[machineId];
              delete backupSpeedBps[machineId];
              lastMachineSample.delete(machineId);
            }
            return { backupProgress, backupSpeedBps, machineOverrides };
          });
          break;
        }
        case 'backup.restore.progress': {
          const machineId = event.progress.machineId;
          set((state) => {
            const restoreProgress = { ...state.restoreProgress };
            // Same rule as a backup's frame and as `engine.jobFor()`: a settled run is an ABSENCE,
            // not a stored terminal frame. Keeping the last one would leave a finished restore
            // rendering as still running for as long as the window stayed open.
            if (event.progress.phase === 'restoring' || event.progress.phase === 'queued') {
              restoreProgress[machineId] = event.progress;
            } else {
              delete restoreProgress[machineId];
            }
            return { restoreProgress };
          });
          break;
        }
        case 'status':
          set((state) => ({
            status: event.status,
            statusError: undefined,
            overrides: pruneOverrides(state.overrides, event.status),
            machineOverrides: pruneMachineOverrides(state.machineOverrides, event.status),
          }));
          break;
        case 'conflict.new':
          // ADR-0005: both sides are already on disk. The UI's only job is to make the decision
          // visible — never to resolve it.
          set((state) =>
            state.conflicts.some(
              (c) =>
                c.vaultId === event.conflict.vaultId &&
                c.pairId === event.conflict.pairId &&
                c.path === event.conflict.path,
            )
              ? state
              : { conflicts: [event.conflict, ...state.conflicts] },
          );
          break;
        case 'activity':
          set((state) => ({ activity: [event.entry, ...state.activity].slice(0, 300) }));
          break;
        case 'vault.state':
        case 'bridge.status':
          void get().refresh();
          break;
        default:
          break;
      }
    });

    const offConnection = api.onConnectionState((connection) => {
      set({ connection });
      if (connection.state === 'connected') void get().refresh();
      else set({ status: undefined, progress: {}, backupProgress: {}, backupSpeedBps: {}, restoreProgress: {} });
    });

    const offPause = api.onPauseState((paused) => set({ paused }));

    const offNavigate = api.onNavigate((target: NavigateTarget) => {
      set({
        route: target === 'settings' ? 'settings' : target === 'conflicts' ? 'conflicts' : 'dashboard',
      });
    });

    return () => {
      offEvent();
      offConnection();
      offPause();
      offNavigate();
      offUpdateState();
    };
  },
}));

// ── selectors ────────────────────────────────────────────────────────────────

const ACTIVE_PHASES: ReadonlySet<string> = new Set(['queued', 'checking', 'transferring']);

export function isActivePhase(phase: string | undefined): boolean {
  return phase !== undefined && ACTIVE_PHASES.has(phase);
}

/** A pair's status with any optimistic override and live progress folded in. */
export function effectivePair(
  vaultId: string,
  pair: FolderPairStatus,
  overrides: Record<string, PairOverride>,
  progress: Record<string, SyncProgress>,
): { pair: FolderPairStatus; live: SyncProgress | undefined; queued: boolean } {
  const key = pairKey(vaultId, pair.pairId);
  const override = overrides[key];
  const live = progress[key] ?? pair.progress;
  const merged: FolderPairStatus =
    override?.enabled === undefined ? pair : { ...pair, enabled: override.enabled };
  return { pair: merged, live, queued: override?.queued === true };
}

export interface Aggregate {
  vaults: number;
  /** Folder pairs in vaults (Scramble Cloud). Direct pairs are counted separately. */
  pairs: number;
  /** Machines synced to directly over SSH. */
  machines: number;
  /** Folder pairs sent to those machines. */
  directPairs: number;
  /** Whole-machine (restic) backups configured on this device. */
  machineBackups: number;
  /**
   * Running jobs across ALL THREE kinds (vault pairs, direct pairs, machine backups), and their
   * combined rate.
   *
   * Deliberately not split: "Throughput" answers "how fast is this device moving data right now",
   * and a NAS transfer moves exactly as many real bytes as a cloud one — or a machine backup. Only
   * counting folder pairs made the readout say "Throughput: —, nothing transferring" while a
   * machine backup was actively uploading gigabytes.
   */
  activeJobs: number;
  speedBps: number;
  conflicts: number;
  needsResync: number;
  errored: number;
  /** Pairs held on an upload-allowance decision the user has not answered yet. */
  pendingDecisions: number;
  /** Pairs waiting for the allowance to reopen. Nothing is wrong; nobody has to act. */
  quotaPaused: number;
}

export function aggregate(
  status: DaemonStatus | undefined,
  progress: Record<string, SyncProgress>,
  backupProgress: Record<string, MachineBackupProgressInfo> = {},
  backupSpeedBps: Record<string, number> = {},
): Aggregate {
  const result: Aggregate = {
    vaults: status?.vaults.length ?? 0,
    pairs: 0,
    machines: status?.directTargets?.length ?? 0,
    directPairs: 0,
    machineBackups: status?.machineBackups?.length ?? 0,
    activeJobs: 0,
    speedBps: 0,
    conflicts: 0,
    needsResync: 0,
    errored: 0,
    pendingDecisions: 0,
    quotaPaused: 0,
  };
  if (status === undefined) return result;

  /*
   * Walk the PAIRS, not the live-progress map. A job that was already running when this window
   * opened is reported inside `status` (`FolderPairStatus.progress`) and has produced no event yet
   * — counting only the event map made the header claim "Everything is up to date" while a folder
   * sat at 34%. Live events win where both exist.
   */
  for (const vault of status.vaults) {
    result.conflicts += vault.totalConflicts;
    for (const pair of vault.folders) {
      result.pairs += 1;
      if (pair.needsResync) result.needsResync += 1;
      // Counted from `hold`, never from live progress: the refusal has to survive a reconnect, and
      // the progress map is wiped on one. This is what stopped the header saying "Everything is up
      // to date" while a 113 GB folder sat declined.
      if (pair.hold?.kind === 'needs-decision' && pair.hold.acknowledgedAt === undefined) {
        result.pendingDecisions += 1;
      }
      if (pair.hold?.kind === 'waiting-for-quota') result.quotaPaused += 1;

      const job = progress[pairKey(vault.id, pair.pairId)] ?? pair.progress;
      if (job === undefined) continue;
      if (isActivePhase(job.phase)) {
        result.activeJobs += 1;
        if (typeof job.speedBps === 'number' && Number.isFinite(job.speedBps)) {
          result.speedBps += job.speedBps;
        }
      }
      if (job.phase === 'error') result.errored += 1;
    }
  }

  /*
   * Direct pairs contribute to the running/throughput figures and nothing else: they have no
   * conflicts (one-way), no bisync baseline, and no upload allowance — see `directPairTone`. The
   * daemon carries a direct pair's target id in the event's `vaultId` field, so `pairKey` works
   * unchanged here.
   */
  for (const target of status.directTargets ?? []) {
    for (const pair of target.folders) {
      result.directPairs += 1;
      const job = progress[pairKey(target.id, pair.pairId)] ?? pair.progress;
      if (job === undefined) continue;
      if (isActivePhase(job.phase)) {
        result.activeJobs += 1;
        if (typeof job.speedBps === 'number' && Number.isFinite(job.speedBps)) {
          result.speedBps += job.speedBps;
        }
      }
      if (job.phase === 'error') result.errored += 1;
    }
  }

  /*
   * Machine backups contribute to the running/throughput figures the same way direct pairs do —
   * see the `activeJobs`/`speedBps` doc above. `backupProgress`/`backupSpeedBps` are already
   * settled-frame-pruned by the `backup.progress` handler (mirrors `pair.progress` for folder
   * pairs), so presence alone means "actively running" — no separate active-phase check needed.
   */
  for (const machine of status.machineBackups ?? []) {
    // `?? machine.progress` for the same reason the folder-pair loop above has it, and it is the
    // same bug: `backupProgress` is event-derived, starts empty on mount and is wiped on every
    // reconnect, so a run already in flight when this window opened produces no entry until the
    // next frame happens to arrive — and the daemon already puts that frame in `status()` for
    // exactly this case. Without the fallback the readout reads "nothing transferring" over a
    // machine backup that is visibly uploading.
    const job = backupProgress[machine.id] ?? machine.progress;
    if (job === undefined || !isActiveBackupPhase(job.phase)) continue;
    result.activeJobs += 1;
    // Only ever the client-derived rate: restic reports no rate of its own, so a `machine.progress`
    // fallback has no speed to contribute — it still counts as an active job, just an unrated one.
    const speed = backupSpeedBps[machine.id];
    if (typeof speed === 'number' && Number.isFinite(speed)) result.speedBps += speed;
  }

  return result;
}

export type Tone = 'ok' | 'sync' | 'warn' | 'error' | 'offline';

/** Overall LED state of a vault, derived from its pairs. */
export function vaultTone(vault: VaultStatus, progress: Record<string, SyncProgress>): Tone {
  if (vault.state === 'ciphertext-only') return 'offline';
  if (vault.state === 'locked') return 'warn';
  if (vault.totalConflicts > 0) return 'error';

  let active = false;
  let failed = false;
  for (const pair of vault.folders) {
    const job = progress[pairKey(vault.id, pair.pairId)] ?? pair.progress;
    if (job === undefined) continue;
    if (isActivePhase(job.phase)) active = true;
    if (job.phase === 'error') failed = true;
  }
  if (failed) return 'error';
  if (active) return 'sync';
  if (vault.folders.some((pair) => pair.needsResync)) return 'warn';
  // Ahead of the `lastSync.ok === false` line below: a declined run IS a failed `lastSync`, and
  // painting it red would say "something broke" about the safety net doing its job.
  if (vault.folders.some((pair) => pair.hold !== undefined)) return 'warn';
  if (vault.lastSync?.ok === false) return 'error';
  return 'ok';
}

/**
 * LED state of one DIRECT folder pair (own hardware over SSH).
 *
 * Deliberately its own function rather than a branch inside {@link pairTone}: a direct pair has no
 * conflicts (one-way), no bisync baseline to be missing, and no quota hold — so every state
 * `pairTone` checks for either cannot happen here or would need a field that does not exist. Fewer
 * states, and none of them borrowed.
 */
export function directPairTone(
  pair: DirectFolderPairStatus,
  live: SyncProgress | undefined,
  queued: boolean,
): Tone {
  if (!pair.enabled) return 'offline';
  if (queued) return 'sync';
  if (live !== undefined) {
    if (live.phase === 'error') return 'error';
    if (isActivePhase(live.phase)) return 'sync';
  }
  // A deliberate stop is not a fault — the daemon logs it at `info`, and the LED must agree.
  if (pair.lastSync?.cancelled === true) return 'offline';
  if (pair.lastSync?.ok === false) return 'error';
  if (pair.lastSync === undefined) return 'offline';
  return 'ok';
}

/**
 * Which phases mean "restic is working on it right now".
 *
 * It is also what decides which frames are KEPT: its complement is exactly "this run has settled",
 * and a settled frame is deleted rather than stored (see the `backup.progress` handler).
 *
 * A `Record` over the phase union rather than a `Set<string>`, because core already states the
 * complement of this (`TERMINAL_BACKUP_PHASES`) and two hand-maintained lists of the same six
 * strings drift the moment a seventh is added. Written this way the compiler refuses the build
 * until a new phase is classified here, which is the only reason this file may hold the list at
 * all — the constant itself is a value in `@lowscramble/core`, which the renderer does not import.
 */
const ACTIVE_BACKUP_PHASES: Record<MachineBackupPhase, boolean> = {
  queued: true,
  scanning: true,
  uploading: true,
  done: false,
  stopped: false,
  error: false,
};

export function isActiveBackupPhase(phase: MachineBackupPhase | undefined): boolean {
  return phase !== undefined && ACTIVE_BACKUP_PHASES[phase];
}

/**
 * LED state of one machine backup.
 *
 * The order is the whole point. "Nothing can be restored" is checked **before** the pause switch and
 * before every hold, because "nothing can be restored" outranks every other thing that could be
 * said about this machine — a paused machine with no snapshot is still a machine that cannot be
 * recovered, and painting it grey would file the one fact the feature exists to state under
 * "nothing to see here". Everything below that line is a genuinely calmer state.
 *
 * `live` decides only whether a run is in flight; how the last one ENDED is read from `machine`.
 * The progress map holds no settled frames (see the `backup.progress` handler) and is wiped on
 * reconnect, so a failure diagnosed from it would quietly disappear when the window reconnects —
 * while `hold` says the same thing from disk.
 */
export function machineTone(
  machine: MachineBackupStatus,
  live: MachineBackupProgressInfo | undefined,
  queued: boolean,
): Tone {
  if (queued || isActiveBackupPhase(live?.phase)) return 'sync';
  // Through the contract's own predicate, never a comparison of its own: the whole point of that
  // function existing is that every other tempting signal can be true while nothing is restorable.
  if (!machineIsRecoverable(machine)) return 'error';
  if (machine.hold?.kind === 'error') return 'error';
  if (!machine.enabled) return 'offline';
  if (machine.hold !== undefined) return 'warn';
  return 'ok';
}

/** LED state of one folder pair. */
export function pairTone(pair: FolderPairStatus, live: SyncProgress | undefined, queued: boolean): Tone {
  if (!pair.enabled) return 'offline';
  if (queued) return 'sync';
  if (pair.conflictCount > 0) return 'error';
  if (live !== undefined) {
    if (live.phase === 'error') return 'error';
    if (live.phase === 'conflict') return 'error';
    if (isActivePhase(live.phase)) return 'sync';
  }
  if (pair.needsResync) return 'warn';
  // Same reason as `vaultTone`: a hold's `lastSync` is `ok: false`, but nothing failed. `parked`
  // is the one hold that IS a fault — we gave up after repeated real failures.
  if (pair.hold !== undefined) return pair.hold.kind === 'parked' ? 'error' : 'warn';
  if (pair.lastSync?.ok === false) return 'error';
  if (pair.lastSync === undefined) return 'offline';
  return 'ok';
}
