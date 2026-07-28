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
import type { CryptOptions, FolderPair, Vault, VaultEncryption, VaultMode } from '@lowscramble/core';
import type {
  ActivityEntry,
  ControlEvent,
  ControlResponse,
  DaemonStatus,
  DeviceSettingsPatch,
  FolderAddInput,
  FolderPatch,
  FsEntry,
  QuotaChoice,
  SyncConflict,
  VaultPatch,
  VaultUiState,
} from '@lowscramble/ipc';

/** Every IPC channel the preload is allowed to use. The main process registers exactly these. */
export const CHANNELS = {
  appInfo: 'lowscramble:app.info',
  openExternal: 'lowscramble:app.openExternal',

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
  /** Tailscale hostname, e.g. `home-server`, `laptop`, `nas`. */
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
   * `install()` drains the local daemon then restarts into the new build. `'manual'` on macOS
   * (unsigned — Gatekeeper/Squirrel.Mac both refuse an unsigned in-place update) and Linux `.deb`
   * installs (electron-updater has no update mechanism for `.deb`) — `install()` there just opens
   * the release page for a manual download.
   */
  installCapability: 'auto' | 'manual';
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
    /** Manual "Check now" — a no-op response if this is an unpackaged dev build. */
    checkNow(): Promise<void>;
    /**
     * "Restart to update" (auto platforms — drains the local daemon first, ADR-0013) or "Download"
     * (manual platforms — opens the release page). Never both prompts the user AND acts silently:
     * the caller decides which label to show from `installCapability`.
     */
    install(): Promise<{ ok: boolean; error?: string }>;
    getAutoCheck(): Promise<boolean>;
    setAutoCheck(enabled: boolean): Promise<boolean>;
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

  conflicts(vaultId?: string): R<{ conflicts: SyncConflict[] }>;
  conflictResolve(
    vaultId: string,
    pairId: string,
    path: string,
    keep: 'local' | 'remote',
  ): R<{ ok: true }>;

  settingsGet(): R<{ device: unknown; global: unknown }>;
  settingsSet(patch: DeviceSettingsPatch): R<{ ok: true }>;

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
