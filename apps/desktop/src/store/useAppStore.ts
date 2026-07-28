import type {
  ActivityEntry,
  DaemonStatus,
  FolderPairStatus,
  SyncConflict,
  SyncProgress,
  VaultStatus,
} from '@lowscramble/ipc';
import { create } from 'zustand';
import type { ConnectionStatus, DeviceCandidate, NavigateTarget, UpdateState } from '../../electron/bridge-api';
import { api, hasBridge } from '@/lib/api';
import { describeError, type DescribedError } from '@/lib/errors';
import { applyTheme, loadTheme, saveTheme, type ThemePref } from '@/lib/theme';

export type Route = 'dashboard' | 'conflicts' | 'activity' | 'settings';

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
  paused: false,
  route: 'dashboard',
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

  attach: () => {
    if (!hasBridge()) return () => undefined;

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
        case 'status':
          set((state) => ({
            status: event.status,
            statusError: undefined,
            overrides: pruneOverrides(state.overrides, event.status),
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
      else set({ status: undefined, progress: {} });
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
  pairs: number;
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
): Aggregate {
  const result: Aggregate = {
    vaults: status?.vaults.length ?? 0,
    pairs: 0,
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
