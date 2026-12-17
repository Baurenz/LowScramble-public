/**
 * The typed shape of the ONE object the renderer ever sees: `window.lowscramble`.
 *
 * Every method here maps to exactly one enumerated IPC channel and exactly one daemon
 * `ControlRequest`. There is deliberately **no** generic `invoke(channel, ...args)` passthrough —
 * a compromised renderer must not be able to reach an operation the bridge does not name, and the
 * main process re-validates every argument before it becomes a control request.
 *
 * This module is types + channel-name constants only. It is imported by the preload (runtime, for
 * the channel names), by the main process (runtime, same), and by the renderer (`import type`
 * only — nothing here may end up in the renderer bundle).
 */
import type {
  CryptOptions,
  DirectFolderPair,
  DirectTarget,
  FolderPair,
  Vault,
  VaultEncryption,
  VaultMode,
} from '@lowscramble/core';
import type {
  ActivityEntry,
  BuildStamp,
  ControlEvent,
  ControlResponse,
  ControlResultMap,
  DaemonStatus,
  DeviceSettingsPatch,
  DirectFolderAddInput,
  DirectFolderPatch,
  DirectTargetCreateInput,
  DirectTargetPatch,
  DirectTargetStatus,
  FolderAddInput,
  FolderPatch,
  FsEntry,
  MachineBackupCreateInput,
  MachineBackupInfo,
  MachineBackupPatch,
  MachineBackupStatus,
  NetworkGateInfo,
  QuotaChoice,
  RestorePointInfo,
  SyncConflict,
  VaultPatch,
  VaultUiState,
} from '@lowscramble/ipc';

/** Every IPC channel the preload is allowed to use. The main process registers exactly these. */
export const CHANNELS = {
  appInfo: 'lowscramble:app.info',
  openExternal: 'lowscramble:app.openExternal',
  openLocalPath: 'lowscramble:app.openLocalPath',

  connectionGet: 'lowscramble:connection.get',
  connectionSet: 'lowscramble:connection.set',
  connectionTest: 'lowscramble:connection.test',

  autostartGet: 'lowscramble:autostart.get',
  autostartSet: 'lowscramble:autostart.set',

  updateCheckNow: 'lowscramble:update.checkNow',
  updateInstall: 'lowscramble:update.install',
  updateStateGet: 'lowscramble:update.stateGet',
  updateAutoCheckGet: 'lowscramble:update.autoCheckGet',
  updateAutoCheckSet: 'lowscramble:update.autoCheckSet',
  updateAutoInstallGet: 'lowscramble:update.autoInstallGet',
  updateAutoInstallSet: 'lowscramble:update.autoInstallSet',

  status: 'lowscramble:status',
  login: 'lowscramble:login',
  loginVerify: 'lowscramble:login.verify',
  logout: 'lowscramble:logout',

  vaultList: 'lowscramble:vault.list',
  vaultCreate: 'lowscramble:vault.create',
  vaultUpdate: 'lowscramble:vault.update',
  vaultDelete: 'lowscramble:vault.delete',
  vaultUnlock: 'lowscramble:vault.unlock',
  vaultLock: 'lowscramble:vault.lock',

  folderAdd: 'lowscramble:folder.add',
  folderUpdate: 'lowscramble:folder.update',
  folderRemove: 'lowscramble:folder.remove',

  syncNow: 'lowscramble:sync.now',
  syncCancel: 'lowscramble:sync.cancel',
  syncResync: 'lowscramble:sync.resync',
  syncDecide: 'lowscramble:sync.decide',
  syncUnstage: 'lowscramble:sync.unstage',

  directTargetList: 'lowscramble:direct.target.list',
  directTargetCreate: 'lowscramble:direct.target.create',
  directTargetUpdate: 'lowscramble:direct.target.update',
  directTargetRemove: 'lowscramble:direct.target.remove',
  directFolderAdd: 'lowscramble:direct.folder.add',
  directFolderUpdate: 'lowscramble:direct.folder.update',
  directFolderRemove: 'lowscramble:direct.folder.remove',
  directSyncNow: 'lowscramble:direct.sync.now',
  directSyncCancel: 'lowscramble:direct.sync.cancel',
  directSyncResync: 'lowscramble:direct.sync.resync',

  backupList: 'lowscramble:backup.list',
  backupCreate: 'lowscramble:backup.create',
  backupUpdate: 'lowscramble:backup.update',
  backupRemove: 'lowscramble:backup.remove',
  backupNow: 'lowscramble:backup.now',
  backupCancel: 'lowscramble:backup.cancel',
  networkStatus: 'lowscramble:network.status',
  networkDecide: 'lowscramble:network.decide',
  backupRestorePoints: 'lowscramble:backup.restorePoints',
  backupBrowse: 'lowscramble:backup.browse',
  backupRestore: 'lowscramble:backup.restore',
  backupRestoreCancel: 'lowscramble:backup.restore.cancel',

  conflictList: 'lowscramble:conflict.list',
  conflictResolve: 'lowscramble:conflict.resolve',

  settingsGet: 'lowscramble:settings.get',
  settingsSet: 'lowscramble:settings.set',

  fsList: 'lowscramble:fs.list',
  fsRoots: 'lowscramble:fs.roots',
  activityList: 'lowscramble:activity.list',
  bridgeRestart: 'lowscramble:bridge.restart',
  daemonShutdown: 'lowscramble:daemon.shutdown',
  diagSpeedtest: 'lowscramble:diag.speedtest',

  pauseGet: 'lowscramble:pause.get',
  pauseSet: 'lowscramble:pause.set',

  /** Native directory picker. Refused unless the daemon is on THIS machine — see below. */
  pickLocalFolder: 'lowscramble:dialog.pickLocalFolder',

  /** Enumerate drivable devices on the tailnet (this machine + peers running a daemon). */
  devicesList: 'lowscramble:devices.list',
  /** Bind (or clear) which daemon reaches a storage device, and at which path. */
  devicesBind: 'lowscramble:devices.bind',
  devicesAutoBind: 'lowscramble:devices.autobind',
  /** One-shot `status` fetch against a device, for the multi-device overview screen. */
  overviewFetchStatus: 'lowscramble:overview.fetchStatus',

  /**
   * The window is `frame: false` (a custom titlebar replaces the OS chrome, see
   * components/shell/Titlebar.tsx), so even minimize/maximize/close have to cross this bridge —
   * there is no native button left to do it. None of these touch the daemon or any secret.
   */
  windowMinimize: 'lowscramble:window.minimize',
  windowToggleMaximize: 'lowscramble:window.toggleMaximize',
  windowClose: 'lowscramble:window.close',
  windowIsMaximized: 'lowscramble:window.isMaximized',
} as const;

/** Main → renderer pushes. */
export const PUSH_CHANNELS = {
  /** A `ControlEvent` forwarded from the daemon's SSE stream. */
  daemonEvent: 'lowscramble:push.event',
  /** The main process's own view of the daemon connection changed. */
  connectionState: 'lowscramble:push.connection',
  /** The tray's Pause toggle was flipped outside the window. */
  pauseState: 'lowscramble:push.pause',
  /** The tray asked the renderer to open a particular view. */
  navigate: 'lowscramble:push.navigate',
  /** The window was maximized/restored — by our own button, a snap gesture, or a double-click. */
  windowMaximized: 'lowscramble:push.windowMaximized',
  /** The auto-updater's state changed — see {@link UpdateState}. */
  updateState: 'lowscramble:push.updateState',
} as const;

export type NavigateTarget = 'dashboard' | 'settings' | 'conflicts';

/** How this GUI reaches a daemon. `local` = same host; `tailscale` = another tailnet device. */
export type ConnectionMode = 'local' | 'tailscale';

/** Non-secret connection descriptor. **Never carries the bearer token** — that lives in the OS keychain. */
export interface ConnectionInfo {
  mode: ConnectionMode;
  /** Tailscale IPv4 of the daemon host. Only present for `mode: 'tailscale'`. */
  host?: string;
  port?: number;
  /** Whether a token for this target is present in the OS keychain. Never the token itself. */
  hasToken: boolean;
  /** Whether the OS keychain backend could be opened at all (false on a headless box). */
  keychainAvailable: boolean;
}

/** What the renderer may send when changing the connection. The token travels inward only. */
export interface ConnectionInput {
  mode: ConnectionMode;
  host?: string;
  port?: number;
  /**
   * Bearer token for a `tailscale` connection (ADR-0007 — mandatory on TCP). Written straight to
   * the OS keychain by the main process and never persisted to any settings file, never logged,
   * and never returned to the renderer.
   */
  token?: string;
}

/**
 * A device this GUI could drive, for the connection switcher. `local` is always this machine over
 * its Unix socket / named pipe (no token); `tailscale` is a tailnet peer reached over TCP.
 */
/**
 * How a device participates.
 *
 * `daemon` — it runs (or can run) a LowScramble daemon, so it is driven directly.
 * `storage` — it holds files but cannot run a daemon (a NAS: too little RAM, no Node), so it is
 *   driven *through* another device that mounts it. It is still a first-class entity in the
 *   picker; only the transport differs.
 *
 * There used to be a third role, `account`, for a synthetic "Scramble Cloud" row that opened the
 * Overview screen (2026-09-08). It was removed on 2026-11-10 when Overview and Backups became the
 * Home screen: the row and the "Overview" menu entry were two doors to the same page, and the
 * account-wide numbers it stood for (upload allowance, storage) now sit at the top of Home.
 */
export type DeviceRole = 'daemon' | 'storage';

/** Which daemon reaches a `storage` device, and where that device's files appear on it. */
/** What {@link LowScrambleBridge.autoBindDevice} found, so the GUI can show its evidence. */
export interface AutoBindResult {
  binding: StorageBinding;
  /** A few entry names from the discovered mount — shown so the user can sanity-check the guess. */
  sample: string[];
  devices: DeviceCandidate[];
}

export interface StorageBinding {
  /** Tailnet IPv4 of the hosting daemon, or `'local'` for this machine. */
  host: string;
  port: number;
  /** Absolute path ON THE HOST where this device is mounted, e.g. `/mnt/nas`. */
  rootPath: string;
}

export interface DeviceCandidate {
  /** Stable key: `'local'` for this machine, the tailnet IPv4 for a peer. */
  id: string;
  kind: ConnectionMode;
  /** Whether this device is driven directly or through a host — see {@link DeviceRole}. */
  role: DeviceRole;
  /** Set for a `storage` device the user has bound to a host daemon. Absent = not set up yet. */
  via?: StorageBinding;
  /** Tailscale hostname, e.g. `homeserver`, `workstation`, `NasBox`. */
  hostname: string;
  /** Lower-cased OS from `tailscale status` (`linux`/`windows`/…). Absent for the local entry. */
  os?: string;
  /** Tailnet IPv4 — present only for `kind: 'tailscale'`. */
  host?: string;
  port?: number;
  online: boolean;
  isThisDevice: boolean;
  /** Probed hint that a daemon is listening (TCP port open). Not a guarantee. */
  hasDaemon: boolean;
  /** A bearer token for this exact target is already in the OS keychain — switch is one click. */
  hasToken: boolean;
}

export type DaemonConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface ConnectionStatus {
  state: DaemonConnectionState;
  info: ConnectionInfo;
  /** Human-readable last failure. Sanitised: never contains a token. */
  lastError?: string;
}

/**
 * `NodeJS.Platform` without depending on `@types/node` — this module is also compiled by the
 * renderer's tsconfig, which deliberately has no Node types.
 */
export type Platform =
  | 'aix'
  | 'android'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'openbsd'
  | 'sunos'
  | 'win32'
  | 'cygwin'
  | 'netbsd';

export interface AppInfo {
  name: string;
  version: string;
  /**
   * Which build {@link version} is — the app's OWN stamp, never the daemon's (that one rides on
   * `DaemonStatus.build`). Absent on an unstamped build; a client renders that, it does not throw.
   */
  build?: BuildStamp;
  electron: string;
  chrome: string;
  node: string;
  platform: Platform;
  packaged: boolean;
}

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

/** The auto-updater's current state, pushed on every change (see `PUSH_CHANNELS.updateState`). */
export interface UpdateState {
  status: UpdateStatus;
  /** Set once a newer version is known (from `update-available` or `update-downloaded`). */
  version?: string;
  progressPercent?: number;
  error?: string;
  /**
   * `'auto'` on Windows (NSIS) and Linux running as the AppImage — {@link LowScrambleBridge.update}'s
   * `install()` drains this device's local daemon (ADR-0013) and then restarts into the new build.
   * `'manual'` on macOS (unsigned — Gatekeeper and Squirrel.Mac both refuse an unsigned in-place
   * update) and on Linux `.deb` installs (electron-updater has no `.deb` mechanism), where
   * `install()` opens the release page for a manual download instead.
   */
  installCapability: 'auto' | 'manual';
  /**
   * Whether the updater downloads a new version by itself and installs it at a quiet moment
   * (`updateGate.ts`) — the user's preference, regardless of platform. It only has an effect where
   * {@link installCapability} is `'auto'`; elsewhere there is nothing it could install.
   */
  autoInstall: boolean;
}

/** Vault creation as the GUI sends it. `passphrase` travels inward only (never echoed back). */
export interface VaultCreateArgs {
  name: string;
  scrambleRemotePath?: string;
  defaultMode: VaultMode;
  /**
   * ADR-0014. Omit (or `'scramble'`) for Scramble Cloud's own end-to-end encryption and no
   * passphrase; `'passphrase'` adds our own crypt layer and then requires {@link passphrase}.
   */
  encryption?: VaultEncryption;
  /** Only meaningful with `encryption: 'passphrase'`. */
  crypt?: Partial<CryptOptions>;
  /** Required with `encryption: 'passphrase'`, and refused by the daemon otherwise. */
  passphrase?: string;
}

type R<T> = Promise<ControlResponse<T>>;

export interface LowScrambleBridge {
  app: {
    info(): Promise<AppInfo>;
    /** Opens `url` in the user's browser. Rejected unless the scheme is `https:`. */
    openExternal(url: string): Promise<boolean>;
    /**
     * Opens `path` in the OS file manager (Explorer/Finder/…). Refused — `ok: false` with a
     * message — unless the daemon this window is currently driving is on this machine; a tailnet
     * daemon's paths belong to a different filesystem. `error` is also set when the OS itself could
     * not open the path (e.g. an unmounted NAS folder).
     */
    openLocalPath(path: string): Promise<{ ok: boolean; error?: string }>;
  };

  connection: {
    get(): Promise<ConnectionStatus>;
    set(input: ConnectionInput): Promise<ConnectionStatus>;
    /**
     * No args: re-probes the PERSISTED connection (the "Try again" retry button).
     * With args: probes the given CANDIDATE values without saving them — what the connection
     * form's own "Test connection" button uses, so it tests what is actually on screen.
     */
    test(input?: ConnectionInput): Promise<ConnectionStatus>;
  };

  autostart: {
    get(): Promise<boolean>;
    set(enabled: boolean): Promise<boolean>;
  };

  update: {
    /** Current state, for the initial paint before the first `onUpdateState` push arrives. */
    getState(): Promise<UpdateState>;
    /** Manual "Check now". Reports an error state rather than throwing on an unpackaged dev build. */
    checkNow(): Promise<void>;
    /**
     * "Restart to update" (auto platforms — drains the local daemon first, ADR-0013) or "Download"
     * (manual platforms — opens the release page). The caller picks the label from
     * {@link UpdateState.installCapability}; this method never guesses which one the user meant.
     */
    install(): Promise<{ ok: boolean; error?: string }>;
    getAutoCheck(): Promise<boolean>;
    setAutoCheck(enabled: boolean): Promise<boolean>;
    /** Download updates by themselves and install them when nothing is running (default on). */
    getAutoInstall(): Promise<boolean>;
    setAutoInstall(enabled: boolean): Promise<boolean>;
  };

  /** Local "pause all syncing" latch held by the main process (also on the tray menu). */
  pause: {
    get(): Promise<boolean>;
    set(paused: boolean): Promise<boolean>;
  };

  /**
   * Open the OS's own directory picker and return the chosen absolute path.
   *
   * **Returns `null` whenever the daemon is not on this machine.** A native picker browses the
   * disks of the computer running the *window*; when the daemon lives on another tailnet host,
   * those paths do not exist there, and offering the dialog would produce a folder pair pointing
   * at nothing. The GUI must use `fs.roots`/`fs.list` — which browse the DAEMON's filesystem — in
   * that case. `null` also covers a cancelled dialog; the caller treats both the same way.
   */
  pickLocalFolder(): Promise<string | null>;

  /** Devices this GUI can drive: this machine + tailnet peers running a daemon. */
  listDevices(): Promise<DeviceCandidate[]>;
  /** Bind a storage device to the daemon that mounts it; pass `null` to forget the binding. */
  bindDevice(deviceId: string, binding: StorageBinding | null): Promise<DeviceCandidate[]>;
  /**
   * Work out which daemon device reaches a storage device and bind it, without asking.
   * `null` means nothing conventional matched and the caller should fall back to asking.
   */
  autoBindDevice(deviceId: string): Promise<AutoBindResult | null>;
  /**
   * One-shot `status` fetch against ANY known device — the multi-device overview screen's building
   * block. Unlike `connection.set`, this never changes which daemon the window is actually driving:
   * it opens a disposable client, fetches once, and is safe to call for every device in parallel.
   */
  fetchDeviceStatus(input: ConnectionInput): R<DaemonStatus>;

  status(): R<DaemonStatus>;
  login(email: string, password: string): R<{ needsVerification: boolean }>;
  loginVerify(code: string): R<{ ok: true }>;
  logout(): R<{ ok: true }>;

  vaults(): R<{ vaults: Vault[] }>;
  vaultCreate(input: VaultCreateArgs): R<{ vault: Vault }>;
  vaultUpdate(vaultId: string, patch: VaultPatch): R<{ vault: Vault }>;
  vaultDelete(vaultId: string, deleteRemote: boolean): R<{ ok: true }>;
  vaultUnlock(vaultId: string, passphrase: string): R<{ state: VaultUiState }>;
  vaultLock(vaultId: string): R<{ state: VaultUiState }>;

  folderAdd(input: FolderAddInput): R<{ pair: FolderPair }>;
  folderUpdate(vaultId: string, pairId: string, patch: FolderPatch): R<{ pair: FolderPair }>;
  folderRemove(vaultId: string, pairId: string): R<{ ok: true }>;

  syncNow(vaultId: string, pairId?: string): R<{ jobIds: string[] }>;
  cancel(vaultId: string, pairId?: string): R<{ cancelled: string[] }>;
  resync(vaultId: string, pairId: string): R<{ jobId: string }>;
  /**
   * Answer a folder's upload-allowance hold.
   *
   * `choice` must be one the daemon itself advertised in that hold's `choices`; anything else comes
   * back `unsupported` rather than being obeyed.
   */
  syncDecide(
    vaultId: string,
    pairId: string,
    choice: QuotaChoice,
  ): R<{ accepted: true; jobId?: string; resumesAt?: number }>;
  /** End a standing "a slice every day" arrangement. Idempotent. */
  syncUnstage(vaultId: string, pairId: string): R<{ ok: true }>;

  /**
   * Direct sync targets — the user's own SSH-reachable machines (a NAS, a home server), reached
   * over Tailscale with no Scramble Cloud in the path. One-way local→remote only.
   */
  directTargets(): R<{ targets: DirectTargetStatus[] }>;
  directTargetCreate(input: DirectTargetCreateInput): R<{ target: DirectTarget }>;
  directTargetUpdate(targetId: string, patch: DirectTargetPatch): R<{ target: DirectTarget }>;
  directTargetRemove(targetId: string): R<{ ok: true }>;
  directFolderAdd(input: DirectFolderAddInput): R<{ pair: DirectFolderPair }>;
  directFolderUpdate(
    targetId: string,
    pairId: string,
    patch: DirectFolderPatch,
  ): R<{ pair: DirectFolderPair }>;
  directFolderRemove(targetId: string, pairId: string): R<{ ok: true }>;
  directSyncNow(targetId: string, pairId?: string): R<{ jobIds: string[] }>;
  directSyncCancel(targetId: string, pairId?: string): R<{ cancelled: string[] }>;
  /** Re-establish a two-way direct pair's bisync baseline. Mirrors `resync` for vault pairs. */
  directSyncResync(targetId: string, pairId: string): R<{ jobId: string }>;

  /**
   * Machine backups — a whole machine captured into a restic repository, with dated restore points.
   *
   * Every one of these addresses the daemon this window is currently connected to, which is also
   * the daemon that will run restic: a machine backs ITSELF up. Configuring homeserver means pointing
   * the connection switcher at homeserver first — its data never routes through this laptop.
   */
  machineBackups(): R<{ machines: MachineBackupStatus[] }>;
  machineBackupCreate(input: MachineBackupCreateInput): R<{ machine: MachineBackupInfo }>;
  /** `patch.enabled` is the pause switch. It RESUMES rather than restarting — see the ipc contract. */
  machineBackupUpdate(machineId: string, patch: MachineBackupPatch): R<{ machine: MachineBackupInfo }>;
  /** Forgets the configuration only. The repository and every restore point in it are left intact. */
  machineBackupRemove(machineId: string): R<{ ok: true }>;
  machineBackupNow(machineId: string): R<{ runId: string }>;
  machineBackupCancel(machineId: string): R<{ cancelled: boolean }>;
  /** Is the connection this daemon uploads over metered, and what did the person decide about it? */
  networkStatus(): R<{ network: NetworkGateInfo }>;
  /**
   * The answer to "this connection is metered". `capBytes` only goes with `allow`. Not gated by the
   * "Pause all syncing" latch: it releases nothing by itself past what the person just chose.
   */
  networkDecide(
    choice: 'allow' | 'wait' | 'trust-network',
    capBytes?: number,
    expectedNetwork?: string,
  ): R<{ network: NetworkGateInfo }>;
  /**
   * List the repository's restore points.
   *
   * Deliberately its own call rather than a field on `status()`: listing a restic repository is a
   * network round-trip over the single-core bridge, and `status()` is polled by every connected
   * client. Ask for it when a user opens a machine's panel, never on a poll.
   */
  machineRestorePoints(
    machineId: string,
    limit?: number,
  ): R<{ machineId: string; restorePoints: RestorePointInfo[] }>;

  /**
   * List ONE directory inside a restore point. Never recursive — a whole-partition snapshot holds
   * millions of entries, so a client browses down rather than asking for the tree.
   */
  machineBrowse(
    machineId: string,
    snapshotId: string,
    path?: string,
  ): R<ControlResultMap['backup.browse']>;

  /**
   * Restore from a restore point.
   *
   * **`target` is a path on the daemon that owns the machine**, not on the machine showing this
   * window — same rule as every machine-backup op, and why a restore needs no key to travel.
   */
  machineRestore(input: {
    machineId: string;
    snapshotId: string;
    target: string;
    include?: string[];
    dryRun?: boolean;
    verify?: boolean;
    allowNonEmpty?: boolean;
  }): R<{ restoreId: string; dryRun: boolean }>;

  machineRestoreCancel(machineId: string): R<{ cancelled: boolean }>;

  conflicts(vaultId?: string): R<{ conflicts: SyncConflict[] }>;
  conflictResolve(
    vaultId: string,
    pairId: string,
    path: string,
    keep: 'local' | 'remote',
  ): R<{ ok: true }>;

  settingsGet(): R<{ device: unknown; global: unknown }>;
  /**
   * `restartRequired` names patched fields that are saved but NOT live yet (the binary paths a
   * long-lived child was spawned from). Render it — "saved" and "in effect" are different facts.
   */
  settingsSet(patch: DeviceSettingsPatch): R<{ ok: true; restartRequired?: string[] }>;

  fsList(path: string): R<{ path: string; parent?: string; entries: FsEntry[] }>;
  fsRoots(): R<{ roots: FsEntry[] }>;
  activity(vaultId?: string, limit?: number): R<{ entries: ActivityEntry[] }>;
  bridgeRestart(): R<{ bridge: import('@lowscramble/ipc').BridgeInfo }>;
  /**
   * Ask THIS device's daemon to drain any in-flight sync job and exit on its own — the safe way to
   * restart it (during development, to pick up a fresh build; later, for an auto-update) instead of
   * killing the process, which on Windows is always forceful (see `Daemon.requestGracefulShutdown`'s
   * doc comment). `LocalDaemonSupervisor` treats the resulting exit like any other and respawns it.
   */
  daemonShutdown(timeoutMs?: number): R<{ accepted: boolean }>;
  /**
   * Ask THIS device's daemon to time its own bridge (Geek mode). Costs real upload quota, so it is
   * only ever called from an explicit user action — never polled.
   */
  diagSpeedtest(probeBytes?: number): R<{ report: import('@lowscramble/core').diag.SpeedTestReport }>;

  /** The custom titlebar's window controls — see `windowMinimize` etc. above. */
  window: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    isMaximized(): Promise<boolean>;
  };

  /** Daemon event stream (SSE, relayed by the main process). Returns an unsubscribe function. */
  onEvent(cb: (event: ControlEvent) => void): () => void;
  onConnectionState(cb: (status: ConnectionStatus) => void): () => void;
  onPauseState(cb: (paused: boolean) => void): () => void;
  onNavigate(cb: (target: NavigateTarget) => void): () => void;
  onWindowMaximized(cb: (maximized: boolean) => void): () => void;
  onUpdateState(cb: (state: UpdateState) => void): () => void;
}
