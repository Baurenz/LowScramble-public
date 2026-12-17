/**
 * Electron preload — the ONLY bridge between the hardened renderer and privileged code.
 *
 * Rules this file exists to enforce:
 *  1. **No generic passthrough.** There is no `invoke(channel, ...args)`. Every capability is a
 *     named method mapped to one fixed channel, so the renderer cannot reach an operation that
 *     was not deliberately granted.
 *  2. **No Node, no Electron internals, no `ipcRenderer` object** cross `contextBridge`. Only
 *     plain functions returning structured-cloneable data.
 *  3. **No secrets, ever.** The ADR-0007 bearer token travels *inward* on `connection.set` and is
 *     written straight into the OS keychain by the main process; nothing here can read it back.
 *  4. Event subscriptions hand back an unsubscribe function and never expose the raw
 *     `IpcRendererEvent` (which carries a `sender` handle) to renderer code.
 *
 * Every type import is `import type` — this file must have zero runtime dependency on
 * `@lowscramble/ipc`, which is a Node package and cannot load in a `sandbox: true` preload.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { CHANNELS, PUSH_CHANNELS } from './bridge-api.js';
import type {
  ConnectionInput,
  ConnectionStatus,
  LowScrambleBridge,
  NavigateTarget,
  UpdateState,
  VaultCreateArgs,
} from './bridge-api.js';
import type {
  ControlEvent,
  DeviceSettingsPatch,
  DirectFolderAddInput,
  DirectFolderPatch,
  DirectTargetCreateInput,
  DirectTargetPatch,
  FolderAddInput,
  FolderPatch,
  MachineBackupCreateInput,
  MachineBackupPatch,
  QuotaChoice,
  VaultPatch,
} from '@lowscramble/ipc';

/** Subscribe to a main→renderer push channel, stripping the IpcRendererEvent. */
function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T): void => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: LowScrambleBridge = {
  app: {
    info: () => ipcRenderer.invoke(CHANNELS.appInfo),
    openExternal: (url: string) => ipcRenderer.invoke(CHANNELS.openExternal, url),
    openLocalPath: (path: string) => ipcRenderer.invoke(CHANNELS.openLocalPath, path),
  },

  connection: {
    get: () => ipcRenderer.invoke(CHANNELS.connectionGet),
    set: (input: ConnectionInput) => ipcRenderer.invoke(CHANNELS.connectionSet, input),
    test: (input?: ConnectionInput) => ipcRenderer.invoke(CHANNELS.connectionTest, input),
  },

  autostart: {
    get: () => ipcRenderer.invoke(CHANNELS.autostartGet),
    set: (enabled: boolean) => ipcRenderer.invoke(CHANNELS.autostartSet, enabled),
  },

  update: {
    getState: () => ipcRenderer.invoke(CHANNELS.updateStateGet),
    checkNow: () => ipcRenderer.invoke(CHANNELS.updateCheckNow),
    install: () => ipcRenderer.invoke(CHANNELS.updateInstall),
    getAutoCheck: () => ipcRenderer.invoke(CHANNELS.updateAutoCheckGet),
    setAutoCheck: (enabled: boolean) => ipcRenderer.invoke(CHANNELS.updateAutoCheckSet, enabled),
    getAutoInstall: () => ipcRenderer.invoke(CHANNELS.updateAutoInstallGet),
    setAutoInstall: (enabled: boolean) => ipcRenderer.invoke(CHANNELS.updateAutoInstallSet, enabled),
  },

  pause: {
    get: () => ipcRenderer.invoke(CHANNELS.pauseGet),
    set: (paused: boolean) => ipcRenderer.invoke(CHANNELS.pauseSet, paused),
  },

  pickLocalFolder: () => ipcRenderer.invoke(CHANNELS.pickLocalFolder),

  listDevices: () => ipcRenderer.invoke(CHANNELS.devicesList),
  bindDevice: (deviceId: string, binding: unknown) =>
    ipcRenderer.invoke(CHANNELS.devicesBind, deviceId, binding),
  autoBindDevice: (deviceId: string) => ipcRenderer.invoke(CHANNELS.devicesAutoBind, deviceId),
  fetchDeviceStatus: (input: unknown) => ipcRenderer.invoke(CHANNELS.overviewFetchStatus, input),

  window: {
    minimize: () => ipcRenderer.invoke(CHANNELS.windowMinimize),
    toggleMaximize: () => ipcRenderer.invoke(CHANNELS.windowToggleMaximize),
    close: () => ipcRenderer.invoke(CHANNELS.windowClose),
    isMaximized: () => ipcRenderer.invoke(CHANNELS.windowIsMaximized),
  },

  status: () => ipcRenderer.invoke(CHANNELS.status),
  login: (email: string, password: string) => ipcRenderer.invoke(CHANNELS.login, email, password),
  loginVerify: (code: string) => ipcRenderer.invoke(CHANNELS.loginVerify, code),
  logout: () => ipcRenderer.invoke(CHANNELS.logout),

  vaults: () => ipcRenderer.invoke(CHANNELS.vaultList),
  vaultCreate: (input: VaultCreateArgs) => ipcRenderer.invoke(CHANNELS.vaultCreate, input),
  vaultUpdate: (vaultId: string, patch: VaultPatch) => ipcRenderer.invoke(CHANNELS.vaultUpdate, vaultId, patch),
  vaultDelete: (vaultId: string, deleteRemote: boolean) =>
    ipcRenderer.invoke(CHANNELS.vaultDelete, vaultId, deleteRemote),
  vaultUnlock: (vaultId: string, passphrase: string) =>
    ipcRenderer.invoke(CHANNELS.vaultUnlock, vaultId, passphrase),
  vaultLock: (vaultId: string) => ipcRenderer.invoke(CHANNELS.vaultLock, vaultId),

  folderAdd: (input: FolderAddInput) => ipcRenderer.invoke(CHANNELS.folderAdd, input),
  folderUpdate: (vaultId: string, pairId: string, patch: FolderPatch) =>
    ipcRenderer.invoke(CHANNELS.folderUpdate, vaultId, pairId, patch),
  folderRemove: (vaultId: string, pairId: string) => ipcRenderer.invoke(CHANNELS.folderRemove, vaultId, pairId),

  syncNow: (vaultId: string, pairId?: string) => ipcRenderer.invoke(CHANNELS.syncNow, vaultId, pairId),
  cancel: (vaultId: string, pairId?: string) => ipcRenderer.invoke(CHANNELS.syncCancel, vaultId, pairId),
  resync: (vaultId: string, pairId: string) => ipcRenderer.invoke(CHANNELS.syncResync, vaultId, pairId),
  syncDecide: (vaultId: string, pairId: string, choice: QuotaChoice) =>
    ipcRenderer.invoke(CHANNELS.syncDecide, vaultId, pairId, choice),
  syncUnstage: (vaultId: string, pairId: string) =>
    ipcRenderer.invoke(CHANNELS.syncUnstage, vaultId, pairId),

  directTargets: () => ipcRenderer.invoke(CHANNELS.directTargetList),
  directTargetCreate: (input: DirectTargetCreateInput) =>
    ipcRenderer.invoke(CHANNELS.directTargetCreate, input),
  directTargetUpdate: (targetId: string, patch: DirectTargetPatch) =>
    ipcRenderer.invoke(CHANNELS.directTargetUpdate, targetId, patch),
  directTargetRemove: (targetId: string) => ipcRenderer.invoke(CHANNELS.directTargetRemove, targetId),
  directFolderAdd: (input: DirectFolderAddInput) => ipcRenderer.invoke(CHANNELS.directFolderAdd, input),
  directFolderUpdate: (targetId: string, pairId: string, patch: DirectFolderPatch) =>
    ipcRenderer.invoke(CHANNELS.directFolderUpdate, targetId, pairId, patch),
  directFolderRemove: (targetId: string, pairId: string) =>
    ipcRenderer.invoke(CHANNELS.directFolderRemove, targetId, pairId),
  directSyncNow: (targetId: string, pairId?: string) =>
    ipcRenderer.invoke(CHANNELS.directSyncNow, targetId, pairId),
  directSyncCancel: (targetId: string, pairId?: string) =>
    ipcRenderer.invoke(CHANNELS.directSyncCancel, targetId, pairId),
  directSyncResync: (targetId: string, pairId: string) =>
    ipcRenderer.invoke(CHANNELS.directSyncResync, targetId, pairId),

  machineBackups: () => ipcRenderer.invoke(CHANNELS.backupList),
  machineBackupCreate: (input: MachineBackupCreateInput) =>
    ipcRenderer.invoke(CHANNELS.backupCreate, input),
  machineBackupUpdate: (machineId: string, patch: MachineBackupPatch) =>
    ipcRenderer.invoke(CHANNELS.backupUpdate, machineId, patch),
  machineBackupRemove: (machineId: string) => ipcRenderer.invoke(CHANNELS.backupRemove, machineId),
  machineBackupNow: (machineId: string) => ipcRenderer.invoke(CHANNELS.backupNow, machineId),
  machineBackupCancel: (machineId: string) => ipcRenderer.invoke(CHANNELS.backupCancel, machineId),
  networkStatus: () => ipcRenderer.invoke(CHANNELS.networkStatus),
  networkDecide: (choice: 'allow' | 'wait' | 'trust-network', capBytes?: number, expectedNetwork?: string) =>
    ipcRenderer.invoke(CHANNELS.networkDecide, choice, capBytes, expectedNetwork),
  machineRestorePoints: (machineId: string, limit?: number) =>
    ipcRenderer.invoke(CHANNELS.backupRestorePoints, machineId, limit),
  machineBrowse: (machineId: string, snapshotId: string, path?: string) =>
    ipcRenderer.invoke(CHANNELS.backupBrowse, machineId, snapshotId, path),
  machineRestore: (input: unknown) => ipcRenderer.invoke(CHANNELS.backupRestore, input),
  machineRestoreCancel: (machineId: string) =>
    ipcRenderer.invoke(CHANNELS.backupRestoreCancel, machineId),

  conflicts: (vaultId?: string) => ipcRenderer.invoke(CHANNELS.conflictList, vaultId),
  conflictResolve: (vaultId: string, pairId: string, path: string, keep: 'local' | 'remote') =>
    ipcRenderer.invoke(CHANNELS.conflictResolve, vaultId, pairId, path, keep),

  settingsGet: () => ipcRenderer.invoke(CHANNELS.settingsGet),
  settingsSet: (patch: DeviceSettingsPatch) => ipcRenderer.invoke(CHANNELS.settingsSet, patch),

  fsList: (path: string) => ipcRenderer.invoke(CHANNELS.fsList, path),
  fsRoots: () => ipcRenderer.invoke(CHANNELS.fsRoots),
  activity: (vaultId?: string, limit?: number) => ipcRenderer.invoke(CHANNELS.activityList, vaultId, limit),
  bridgeRestart: () => ipcRenderer.invoke(CHANNELS.bridgeRestart),
  daemonShutdown: (timeoutMs?: number) => ipcRenderer.invoke(CHANNELS.daemonShutdown, timeoutMs),
  diagSpeedtest: (probeBytes?: number) => ipcRenderer.invoke(CHANNELS.diagSpeedtest, probeBytes),

  onEvent: (cb: (event: ControlEvent) => void) => subscribe(PUSH_CHANNELS.daemonEvent, cb),
  onConnectionState: (cb: (status: ConnectionStatus) => void) => subscribe(PUSH_CHANNELS.connectionState, cb),
  onPauseState: (cb: (paused: boolean) => void) => subscribe(PUSH_CHANNELS.pauseState, cb),
  onNavigate: (cb: (target: NavigateTarget) => void) => subscribe(PUSH_CHANNELS.navigate, cb),
  onWindowMaximized: (cb: (maximized: boolean) => void) => subscribe(PUSH_CHANNELS.windowMaximized, cb),
  onUpdateState: (cb: (state: UpdateState) => void) => subscribe(PUSH_CHANNELS.updateState, cb),
};

contextBridge.exposeInMainWorld('lowscramble', api);
