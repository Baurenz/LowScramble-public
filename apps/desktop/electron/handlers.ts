import type { ControlRequest, ControlResponse, VaultCreateInput, FolderAddInput } from '@lowscramble/ipc';
import { BrowserWindow, app, dialog, ipcMain } from 'electron';
import { CHANNELS, type AppInfo, type ConnectionInput, type ConnectionStatus } from './bridge-api.js';
import type { AutoUpdateController } from './autoUpdate.js';
import type { ConnectionStore } from './connection.js';
import type { DaemonBridge } from './daemon.js';
import { getAutostart, setAutostart } from './autostart.js';
import { openExternalSafely } from './security.js';
import { discoverDevices } from './devices.js';
import { findStorageHost } from './storageProbe.js';
import * as v from './validate.js';

/**
 * Every privileged operation the renderer can reach, and nothing else.
 *
 * Each handler: validate → build a typed `ControlRequest` → hand it to the main process's
 * `DaemonBridge`. A validation failure never throws across the IPC boundary; it comes back as a
 * `bad_request` `ControlResponse`, the same shape the daemon itself would return.
 */

export interface HandlerContext {
  bridge: DaemonBridge;
  connections: ConnectionStore;
  updates: AutoUpdateController;
  isPaused(): boolean;
  setPaused(paused: boolean): void;
  reconnect(): Promise<ConnectionStatus>;
  /** Ensure a local daemon is running (used when switching to "This device"). Returns whether one is up. */
  ensureLocalDaemon(): Promise<boolean>;
}

type Handler = (...args: unknown[]) => Promise<unknown>;

function badRequest(message: string): ControlResponse<never> {
  return { ok: false, error: { code: 'bad_request', message } };
}

/**
 * Wrap a handler so validation errors become typed responses instead of IPC exceptions.
 *
 * **Strips the leading Electron `IpcMainInvokeEvent`.** `ipcMain.handle` always calls its listener
 * as `(event, ...args)`; the wrapped `fn` is written against the real payload args only (e.g.
 * `(email, password)`), so the event must be dropped here. Without this, every argument-taking
 * guarded handler bound its first real parameter to the event object — surfacing as
 * "<name> must be a string" the moment it was exercised (found live via the login form, 2026-07-23).
 */
function guarded<T>(fn: (...args: unknown[]) => Promise<ControlResponse<T>>): Handler {
  return async (_event: unknown, ...args: unknown[]) => {
    try {
      return await fn(...args);
    } catch (err) {
      if (err instanceof v.ValidationError) return badRequest(err.message);
      console.error('[ipc] handler failed:', err instanceof Error ? err.message : err);
      return { ok: false, error: { code: 'internal', message: 'Internal error in the desktop shell.' } };
    }
  };
}

export function registerIpcHandlers(ctx: HandlerContext): void {
  const send = <T>(req: ControlRequest): Promise<ControlResponse<T>> => ctx.bridge.request<T>(req);

  // ── app ────────────────────────────────────────────────────────────────────
  ipcMain.handle(CHANNELS.appInfo, async (): Promise<AppInfo> => ({
    name: 'LowScramble',
    version: app.getVersion(),
    electron: process.versions['electron'] ?? 'unknown',
    chrome: process.versions['chrome'] ?? 'unknown',
    node: process.versions.node,
    platform: process.platform,
    packaged: app.isPackaged,
  }));

  ipcMain.handle(CHANNELS.openExternal, async (_e, url: unknown) => {
    if (typeof url !== 'string') return false;
    return openExternalSafely(url);
  });

  // ── connection (main-process-owned; the token never crosses back) ───────────
  ipcMain.handle(CHANNELS.connectionGet, async () => ctx.bridge.status());

  ipcMain.handle(CHANNELS.connectionSet, async (_e, raw: unknown): Promise<ConnectionStatus> => {
    const obj = v.record(raw, 'connection');
    const mode = obj['mode'];
    if (mode !== 'local' && mode !== 'tailscale') throw new v.ValidationError('connection.mode is invalid');
    const host = obj['host'] === undefined ? undefined : v.str(obj['host'], 'connection.host', 64);
    const port = v.optInt(obj['port'], 'connection.port', 1, 65535);
    const token = obj['token'] === undefined ? undefined : v.str(obj['token'], 'connection.token', 4096);
    const input: ConnectionInput = {
      mode,
      ...(host !== undefined ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(token !== undefined ? { token } : {}),
    };
    await ctx.connections.set(input);
    // Switching to "This device" must actually have a daemon to reach — start (or adopt) one
    // before probing, or the switch would just report "Unreachable" on a machine that could
    // trivially run its own daemon. If none could be started (packaged build with no bundled
    // daemon yet, or a dev checkout missing packages/daemon/dist), the reconnect below still
    // reports the honest "Unreachable" rather than this failing silently.
    if (mode === 'local') {
      const up = await ctx.ensureLocalDaemon();
      if (!up) console.warn('[connection] switched to local, but no local daemon could be started');
    }
    return ctx.reconnect();
  });

  ipcMain.handle(CHANNELS.connectionTest, async (_e, raw?: unknown): Promise<ConnectionStatus> => {
    // No args (the "Try again" retry button): re-probe the PERSISTED connection.
    if (raw === undefined) return ctx.reconnect();
    // Args given (the connection form's "Test connection" button): probe the CANDIDATE values
    // currently on screen, which may not be saved yet — never the stale persisted connection.
    const obj = v.record(raw, 'connection');
    const mode = obj['mode'];
    if (mode !== 'local' && mode !== 'tailscale') throw new v.ValidationError('connection.mode is invalid');
    const host = obj['host'] === undefined ? undefined : v.str(obj['host'], 'connection.host', 64);
    const port = v.optInt(obj['port'], 'connection.port', 1, 65535);
    const token = obj['token'] === undefined ? undefined : v.str(obj['token'], 'connection.token', 4096);
    const input: ConnectionInput = {
      mode,
      ...(host !== undefined ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(token !== undefined ? { token } : {}),
    };
    return ctx.bridge.testValues(input);
  });

  // ── autostart ──────────────────────────────────────────────────────────────
  ipcMain.handle(CHANNELS.autostartGet, async () => getAutostart());
  ipcMain.handle(CHANNELS.autostartSet, async (_e, enabled: unknown) => setAutostart(v.bool(enabled, 'enabled')));

  // ── auto-update — a desktop-shell concern, not a daemon control op, so these return raw
  // values rather than going through `send`/`guarded` like the daemon-facing handlers below ──────
  ipcMain.handle(CHANNELS.updateStateGet, async () => ctx.updates.state);
  ipcMain.handle(CHANNELS.updateCheckNow, async () => {
    await ctx.updates.checkNow();
  });
  ipcMain.handle(CHANNELS.updateInstall, async () => ctx.updates.install());
  ipcMain.handle(CHANNELS.updateAutoCheckGet, async () => ctx.updates.getAutoCheck());
  ipcMain.handle(CHANNELS.updateAutoCheckSet, async (_e, enabled: unknown) =>
    ctx.updates.setAutoCheck(v.bool(enabled, 'enabled')),
  );

  // ── local pause latch ──────────────────────────────────────────────────────
  ipcMain.handle(CHANNELS.pauseGet, async () => ctx.isPaused());
  ipcMain.handle(CHANNELS.pauseSet, async (_e, paused: unknown) => {
    ctx.setPaused(v.bool(paused, 'paused'));
    return ctx.isPaused();
  });

  // ── native directory picker ────────────────────────────────────────────────
  // Widens nothing: the renderer never receives a handle, only a string the user themselves chose
  // in an OS dialog, and that string still goes through `v.fsPath` on its way into `folder.add`.
  //
  // Refused outright when the daemon is remote. The dialog browses the disks of the machine
  // showing this window; a tailnet daemon syncs the disks of a *different* machine, so a path
  // picked here would be meaningless there. That case has its own answer — `fs.roots`/`fs.list`,
  // which browse the daemon's filesystem — and the GUI falls back to it.
  ipcMain.handle(CHANNELS.pickLocalFolder, async (event): Promise<string | null> => {
    const status = await ctx.bridge.status();
    if (status.info.mode !== 'local') return null;

    const options = {
      title: 'Choose a folder to sync',
      properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'] as const,
    };
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = win === null
      ? await dialog.showOpenDialog({ ...options, properties: [...options.properties] })
      : await dialog.showOpenDialog(win, { ...options, properties: [...options.properties] });

    if (result.canceled) return null;
    return result.filePaths[0] ?? null;
  });

  // ── device discovery (tailnet switcher) ─────────────────────────────────────
  // Main-process only: runs the local `tailscale` CLI to enumerate drivable devices. Never a
  // daemon control-API op — discovery is how you FIND a daemon, so it can't require one.
  ipcMain.handle(CHANNELS.devicesList, async () =>
    discoverDevices(
      (host, port) => ctx.connections.tokenFor(host, port),
      ctx.connections.storageBindings(),
    ),
  );

  // Work out which daemon reaches a storage device, instead of making the user look it up. Only
  // when this comes back empty does the GUI fall back to asking.
  ipcMain.handle(CHANNELS.devicesAutoBind, async (_e, deviceId: unknown) => {
    const id = v.str(deviceId, 'deviceId', 128);
    const devices = await discoverDevices(
      (host, port) => ctx.connections.tokenFor(host, port),
      ctx.connections.storageBindings(),
    );
    const storage = devices.find((d) => d.id === id);
    if (storage === undefined) throw new Error('Unknown device.');
    const found = await findStorageHost(storage, devices, (host, port) =>
      ctx.connections.tokenFor(host, port),
    );
    if (found === undefined) return null;
    ctx.connections.bindStorage(id, found.binding);
    return {
      binding: found.binding,
      sample: found.sample,
      devices: await discoverDevices(
        (host, port) => ctx.connections.tokenFor(host, port),
        ctx.connections.storageBindings(),
      ),
    };
  });

  ipcMain.handle(CHANNELS.devicesBind, async (_e, deviceId: unknown, binding: unknown) => {
    const id = v.str(deviceId, 'deviceId', 128);
    if (binding === null || binding === undefined) {
      ctx.connections.bindStorage(id, null);
    } else {
      const obj = v.record(binding, 'binding');
      const host = v.str(obj['host'], 'binding.host', 64);
      const port = v.optInt(obj['port'], 'binding.port', 1, 65535) ?? 47433;
      const rootPath = v.str(obj['rootPath'], 'binding.rootPath', 4096);
      // `bindStorage` re-validates the host against the tailnet range (ADR-0007) before persisting.
      ctx.connections.bindStorage(id, { host, port, rootPath });
    }
    return discoverDevices(
      (host, port) => ctx.connections.tokenFor(host, port),
      ctx.connections.storageBindings(),
    );
  });

  // ── window controls (frame: false — see components/shell/Titlebar.tsx) ─────
  ipcMain.handle(CHANNELS.windowMinimize, async (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipcMain.handle(CHANNELS.windowToggleMaximize, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win === null) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });

  ipcMain.handle(CHANNELS.windowClose, async (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  ipcMain.handle(CHANNELS.windowIsMaximized, async (event): Promise<boolean> => {
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
  });

  // ── status & session ───────────────────────────────────────────────────────
  ipcMain.handle(CHANNELS.status, guarded(async () => send({ op: 'status' })));

  ipcMain.handle(
    CHANNELS.login,
    guarded(async (email, password) =>
      send({
        op: 'login',
        email: v.str(email, 'email', 320),
        // Travels inward only; never persisted here and never echoed back (ipc contract rule).
        password: v.str(password, 'password', 1024),
      }),
    ),
  );

  ipcMain.handle(
    CHANNELS.loginVerify,
    guarded(async (code) => send({ op: 'login.verify', code: v.str(code, 'code', 16) })),
  );

  ipcMain.handle(CHANNELS.logout, guarded(async () => send({ op: 'logout' })));

  // ── vaults ─────────────────────────────────────────────────────────────────
  ipcMain.handle(CHANNELS.vaultList, guarded(async () => send({ op: 'vault.list' })));

  ipcMain.handle(
    CHANNELS.vaultCreate,
    guarded(async (raw) => {
      const obj = v.record(raw, 'input');
      const scrambleRemotePath =
        obj['scrambleRemotePath'] === undefined ? undefined : v.fsPath(obj['scrambleRemotePath'], 'input.scrambleRemotePath');
      const crypt = v.cryptOptions(obj['crypt'], 'input.crypt');
      // ADR-0014: the default vault has NO passphrase, so requiring one here would make the
      // ordinary case impossible to create from the GUI. Required only when the user opted into
      // our own crypt layer; otherwise validated if present and forwarded so the daemon can
      // REFUSE it — dropping it silently would turn "protect this with my passphrase" into
      // "store it unprotected".
      const encryption = v.optVaultEncryption(obj['encryption'], 'input.encryption');
      const passphrase =
        encryption === 'passphrase' || obj['passphrase'] !== undefined
          ? v.str(obj['passphrase'], 'input.passphrase', 1024)
          : undefined;
      const input: VaultCreateInput = {
        name: v.str(obj['name'], 'input.name', 256),
        defaultMode: v.vaultMode(obj['defaultMode'], 'input.defaultMode'),
        ...(encryption !== undefined ? { encryption } : {}),
        ...(passphrase !== undefined ? { passphrase } : {}),
        ...(scrambleRemotePath !== undefined ? { scrambleRemotePath } : {}),
        ...(crypt !== undefined ? { crypt } : {}),
      };
      return send({ op: 'vault.create', input });
    }),
  );

  ipcMain.handle(
    CHANNELS.vaultUpdate,
    guarded(async (vaultId, patch) =>
      send({ op: 'vault.update', vaultId: v.id(vaultId, 'vaultId'), patch: v.vaultPatch(patch, 'patch') }),
    ),
  );

  ipcMain.handle(
    CHANNELS.vaultDelete,
    guarded(async (vaultId, deleteRemote) =>
      send({
        op: 'vault.delete',
        vaultId: v.id(vaultId, 'vaultId'),
        // The GUI is required to gate this behind a typed confirmation; the flag is still
        // explicitly boolean-validated so a truthy value can never widen it.
        deleteRemote: v.bool(deleteRemote, 'deleteRemote'),
      }),
    ),
  );

  ipcMain.handle(
    CHANNELS.vaultUnlock,
    guarded(async (vaultId, passphrase) =>
      send({
        op: 'vault.unlock',
        vaultId: v.id(vaultId, 'vaultId'),
        passphrase: v.str(passphrase, 'passphrase', 1024),
      }),
    ),
  );

  ipcMain.handle(
    CHANNELS.vaultLock,
    guarded(async (vaultId) => send({ op: 'vault.lock', vaultId: v.id(vaultId, 'vaultId') })),
  );

  // ── folder pairs ───────────────────────────────────────────────────────────
  ipcMain.handle(
    CHANNELS.folderAdd,
    guarded(async (raw) => {
      const obj = v.record(raw, 'input');
      const remoteSubpath =
        obj['remoteSubpath'] === undefined ? undefined : v.fsPath(obj['remoteSubpath'], 'input.remoteSubpath');
      const mode = v.optVaultMode(obj['mode'], 'input.mode');
      const excludes = v.optStrArray(obj['excludes'], 'input.excludes');
      const input: FolderAddInput = {
        vaultId: v.id(obj['vaultId'], 'input.vaultId'),
        localPath: v.fsPath(obj['localPath'], 'input.localPath'),
        ...(remoteSubpath !== undefined ? { remoteSubpath } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(excludes !== undefined ? { excludes } : {}),
      };
      return send({ op: 'folder.add', input });
    }),
  );

  ipcMain.handle(
    CHANNELS.folderUpdate,
    guarded(async (vaultId, pairId, patch) =>
      send({
        op: 'folder.update',
        vaultId: v.id(vaultId, 'vaultId'),
        pairId: v.id(pairId, 'pairId'),
        patch: v.folderPatch(patch, 'patch'),
      }),
    ),
  );

  ipcMain.handle(
    CHANNELS.folderRemove,
    guarded(async (vaultId, pairId) =>
      send({ op: 'folder.remove', vaultId: v.id(vaultId, 'vaultId'), pairId: v.id(pairId, 'pairId') }),
    ),
  );

  // ── sync ───────────────────────────────────────────────────────────────────
  ipcMain.handle(
    CHANNELS.syncNow,
    guarded(async (vaultId, pairId) => {
      if (ctx.isPaused()) {
        return { ok: false, error: { code: 'busy', message: 'Syncing is paused on this device.' } };
      }
      const pair = v.optId(pairId, 'pairId');
      return send({ op: 'sync.now', vaultId: v.id(vaultId, 'vaultId'), ...(pair !== undefined ? { pairId: pair } : {}) });
    }),
  );

  ipcMain.handle(
    CHANNELS.syncCancel,
    guarded(async (vaultId, pairId) => {
      const pair = v.optId(pairId, 'pairId');
      return send({ op: 'sync.cancel', vaultId: v.id(vaultId, 'vaultId'), ...(pair !== undefined ? { pairId: pair } : {}) });
    }),
  );

  ipcMain.handle(
    CHANNELS.syncResync,
    guarded(async (vaultId, pairId) =>
      send({ op: 'sync.resync', vaultId: v.id(vaultId, 'vaultId'), pairId: v.id(pairId, 'pairId') }),
    ),
  );

  // Deliberately NOT behind the "Pause all syncing" latch that guards `sync.now`: deciding is not
  // syncing. A paused device that could not answer a hold would make the dialog un-answerable, and
  // one of the answers ("not now") is the user asking for *less* work, not more.
  ipcMain.handle(
    CHANNELS.syncDecide,
    guarded(async (vaultId, pairId, choice) =>
      send({
        op: 'sync.decide',
        vaultId: v.id(vaultId, 'vaultId'),
        pairId: v.id(pairId, 'pairId'),
        choice: v.quotaChoice(choice),
      }),
    ),
  );

  // Same reasoning as `sync.decide`: stopping a standing arrangement asks for LESS work, so it must
  // stay reachable while the device is paused.
  ipcMain.handle(
    CHANNELS.syncUnstage,
    guarded(async (vaultId, pairId) =>
      send({ op: 'sync.unstage', vaultId: v.id(vaultId, 'vaultId'), pairId: v.id(pairId, 'pairId') }),
    ),
  );

  // ── conflicts (ADR-0005: both sides are always preserved; the USER picks) ───
  ipcMain.handle(
    CHANNELS.conflictList,
    guarded(async (vaultId) => {
      const id = v.optId(vaultId, 'vaultId');
      return send({ op: 'conflict.list', ...(id !== undefined ? { vaultId: id } : {}) });
    }),
  );

  ipcMain.handle(
    CHANNELS.conflictResolve,
    guarded(async (vaultId, pairId, path, keep) =>
      send({
        op: 'conflict.resolve',
        vaultId: v.id(vaultId, 'vaultId'),
        pairId: v.id(pairId, 'pairId'),
        path: v.fsPath(path, 'path'),
        keep: v.keepSide(keep, 'keep'),
      }),
    ),
  );

  // ── settings ───────────────────────────────────────────────────────────────
  ipcMain.handle(CHANNELS.settingsGet, guarded(async () => send({ op: 'settings.get' })));

  ipcMain.handle(
    CHANNELS.settingsSet,
    guarded(async (patch) => send({ op: 'settings.set', patch: v.deviceSettingsPatch(patch, 'patch') })),
  );

  // ── browsing & diagnostics ─────────────────────────────────────────────────
  ipcMain.handle(
    CHANNELS.fsList,
    guarded(async (path) => send({ op: 'fs.list', path: v.fsPath(path, 'path') })),
  );

  ipcMain.handle(CHANNELS.fsRoots, guarded(async () => send({ op: 'fs.roots' })));

  ipcMain.handle(
    CHANNELS.activityList,
    guarded(async (vaultId, limit) => {
      const id = v.optId(vaultId, 'vaultId');
      const max = v.optInt(limit, 'limit', 1, 1000);
      return send({
        op: 'activity.list',
        ...(id !== undefined ? { vaultId: id } : {}),
        ...(max !== undefined ? { limit: max } : {}),
      });
    }),
  );

  ipcMain.handle(CHANNELS.bridgeRestart, guarded(async () => send({ op: 'bridge.restart' })));

  ipcMain.handle(
    CHANNELS.daemonShutdown,
    guarded(async (timeoutMs) => {
      const ms = v.optInt(timeoutMs, 'timeoutMs', 0, 900_000);
      return send({ op: 'daemon.shutdown', ...(ms !== undefined ? { timeoutMs: ms } : {}) });
    }),
  );

  ipcMain.handle(
    CHANNELS.diagSpeedtest,
    guarded(async (probeBytes) => {
      const bytes = v.optInt(probeBytes, 'probeBytes', 1, 64 * 1024 * 1024);
      return send({ op: 'diag.speedtest', ...(bytes !== undefined ? { probeBytes: bytes } : {}) });
    }),
  );
}

/** Remove every handler this module registered (used on quit / for a clean re-register). */
export function unregisterIpcHandlers(): void {
  for (const channel of Object.values(CHANNELS)) ipcMain.removeHandler(channel);
}
