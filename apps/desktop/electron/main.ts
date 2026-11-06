/**
 * Electron main process — the thin desktop shell.
 *
 * SECURITY (SECURITY.md rule 6 + ADR-0001): the renderer is hardened — contextIsolation ON,
 * nodeIntegration OFF, sandbox ON — and every privileged action goes through a minimal, explicitly
 * enumerated preload bridge into THIS process, which is the only one that ever holds a
 * `ControlClient`, the bearer token, or a socket.
 *
 * The daemon may live on this machine (Unix socket / named pipe, ADR-0004) or on another tailnet
 * device (TCP to a `100.64.0.0/10` address + mandatory bearer token, ADR-0007). Which one is a
 * user setting; the renderer never learns the token either way.
 */
import { BrowserWindow, app, session } from 'electron';
import { join } from 'node:path';
import type { DaemonStatus } from '@lowscramble/ipc';
import { PUSH_CHANNELS, type ConnectionStatus, type NavigateTarget } from './bridge-api.js';
import { AutoUpdateController } from './autoUpdate.js';
import { ensureAutostartOnLaunch } from './autostart.js';
import { ConnectionStore } from './connection.js';
import { DaemonBridge } from './daemon.js';
import { registerIpcHandlers, unregisterIpcHandlers } from './handlers.js';
import { LocalDaemonSupervisor } from './localDaemon.js';
import { assetPath, rendererIndexHtml } from './paths.js';
import {
  applyCspHeader,
  hardenWebContents,
  hardenWindow,
  lockDownSession,
  makeAppUrlPredicate,
} from './security.js';
import { TrayController, type TrayState } from './tray.js';

/**
 * The renderer's privilege envelope. Exported so it is testable and so any future window creation
 * has exactly one place to copy from.
 */
export const HARDENED_WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  /** Belt-and-braces: `<webview>` is also refused at `will-attach-webview`. */
  webviewTag: false,
  /** No Node privileges leaking into an iframe either. */
  nodeIntegrationInSubFrames: false,
  spellcheck: false,
} as const;

const APP_ID = 'link.mycel.lowscramble';

/** Set by electron-vite in dev; undefined in a production build. */
const devServerUrl = process.env['ELECTRON_RENDERER_URL'];

const PROD_CSP = [
  `default-src 'none'`,
  `script-src 'self'`,
  `style-src 'self' 'unsafe-inline'`,
  `img-src 'self' data:`,
  `font-src 'self' data:`,
  `connect-src 'none'`,
  `object-src 'none'`,
  `frame-src 'none'`,
  `frame-ancestors 'none'`,
  `base-uri 'none'`,
  `form-action 'none'`,
].join('; ');

// ── single-instance lock ─────────────────────────────────────────────────────
// A second launch must focus the running window, not start a second tray icon and a second
// daemon connection.
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
}

let mainWindow: BrowserWindow | undefined;
let tray: TrayController | undefined;
let isQuitting = false;
let shutdownStarted = false;
let paused = false;

const connections = new ConnectionStore();
const bridge = new DaemonBridge(connections);
const localDaemon = new LocalDaemonSupervisor();
const updates = new AutoUpdateController(bridge, connections, () => localDaemon.stop());

const isAppUrl = makeAppUrlPredicate(devServerUrl, join(import.meta.dirname, '..', 'renderer'));

function startedHidden(): boolean {
  return process.argv.includes('--hidden');
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 880,
    minHeight: 600,
    show: false,
    backgroundColor: '#08060f',
    autoHideMenuBar: true,
    title: 'LowScramble',
    icon: assetPath('icons', '256x256.png'),
    // No OS chrome: components/shell/Titlebar.tsx is the whole titlebar, drawn in the same glass
    // language as the rest of the app rather than a mismatched native strip on top of it.
    frame: false,
    webPreferences: {
      ...HARDENED_WEB_PREFERENCES,
      preload: join(import.meta.dirname, '..', 'preload', 'index.cjs'),
    },
  });

  hardenWindow(win);

  win.once('ready-to-show', () => {
    if (!startedHidden()) win.show();
  });

  // Closing the window hides to the tray. A real quit only happens from the tray menu or an
  // explicit `app.quit()` — `isQuitting` is the single source of truth for that.
  win.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    win.hide();
  });

  win.on('closed', () => {
    mainWindow = undefined;
  });

  // The custom titlebar's maximize/restore icon needs to reflect the real state, including
  // reaching it another way (a snap gesture, a double-click on the drag region).
  win.on('maximize', () => pushToRenderer(PUSH_CHANNELS.windowMaximized, true));
  win.on('unmaximize', () => pushToRenderer(PUSH_CHANNELS.windowMaximized, false));

  if (devServerUrl !== undefined) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(rendererIndexHtml());
  }

  return win;
}

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow();
    mainWindow.once('ready-to-show', () => mainWindow?.show());
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
    return;
  }
  showWindow();
}

function pushToRenderer(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

function navigate(target: NavigateTarget): void {
  showWindow();
  pushToRenderer(PUSH_CHANNELS.navigate, target);
}

function setPaused(next: boolean): void {
  paused = next;
  tray?.setPaused(next);
  pushToRenderer(PUSH_CHANNELS.pauseState, next);
}

/** Map the connection state onto the tray's four visual states. */
function trayStateFor(status: ConnectionStatus): TrayState {
  switch (status.state) {
    case 'connected':
      return 'idle';
    case 'error':
      return 'error';
    default:
      return 'disconnected';
  }
}

async function syncEverything(): Promise<void> {
  if (paused) return;
  const res = await bridge.request<{ vaults: { id: string }[] }>({ op: 'vault.list' });
  if (!res.ok || !res.data) return;
  for (const vault of res.data.vaults) {
    await bridge.request({ op: 'sync.now', vaultId: vault.id });
  }
}

/** True while the tray is showing a bridge fault, so the recovery event knows to clear it. */
let bridgeFaultOnTray = false;
/** Scramble's own API is down (bridge condition `upstream-down`), as last reported by the daemon. */
let upstreamDownNow = false;
let upstreamDownDetail = '';
/**
 * The ids of the daemon's Scramble vaults, from the last status. A failed job only reads as "the
 * outage" when it is one of THESE: a direct-SFTP (NAS) job never touches Scramble, so its failure
 * during an outage is its own news and must keep the plain error state.
 */
let scrambleVaultIds: ReadonlySet<string> = new Set();
/** Whether the daemon connection is up, so a late status response cannot repaint a dropped link. */
let daemonConnected = false;

/**
 * Where the tray comes to rest when nothing is running. `bridge.status` fires once per CHANGE, so
 * every later `sync.progress` frame (a job that was already in flight, the direct SFTP scheduler
 * which an outage does not gate) or a reconnect used to overwrite the outage state with a plain
 * "Idle" and nothing re-asserted it. Anything that used to say `idle` says this instead.
 */
function restingTrayState(): { state: TrayState; detail: string } {
  return upstreamDownNow
    ? { state: 'upstream-down', detail: upstreamDownDetail }
    : { state: 'idle', detail: '' };
}

/**
 * Drive the tray from a daemon status snapshot. Shared by the `status` heartbeat and the one-off
 * fetch after a (re)connect, because the daemon replays neither `bridge.status` nor `status` on
 * subscribe: without the fetch a reconnect during an outage read "Idle — everything in sync" until
 * the next heartbeat (up to 30 s).
 */
function applyDaemonStatus(status: DaemonStatus): void {
  tray?.setConflicts(status.vaults.reduce((sum, vlt) => sum + vlt.totalConflicts, 0));
  scrambleVaultIds = new Set(status.vaults.map((vlt) => vlt.id));
  // Always refreshed — also while a decision is pending — so the flags never go stale behind it.
  const bridgeInfo = status.bridge;
  upstreamDownNow = bridgeInfo?.condition === 'upstream-down';
  upstreamDownDetail = upstreamDownNow ? (bridgeInfo?.lastError ?? '') : '';
  // Driven from `status`, not from `sync.progress`, because this has to be DURABLE: the
  // progress stream is transient and a reconnect would drop the tray back to "idle" while a
  // folder is still held. `status` carries the hold itself and repeats on a heartbeat.
  const pending = status.vaults.reduce(
    (sum, vlt) =>
      sum +
      vlt.folders.filter((f) => f.hold?.kind === 'needs-decision' && f.hold.acknowledgedAt === undefined)
        .length,
    0,
  );
  if (pending > 0) {
    tray?.setState(
      'attention',
      pending === 1
        ? 'A folder needs an upload-allowance decision'
        : `${String(pending)} folders need an upload-allowance decision`,
    );
  } else if (upstreamDownNow && tray?.current() === 'idle') {
    // The heartbeat repeats the bridge's condition, so the tray converges on the truth even if the
    // one-shot `bridge.status` event was missed or overwritten by a progress frame. Only an idle
    // tray is touched — a running sync or an unresolved conflict outranks both states.
    tray.setState('upstream-down', upstreamDownDetail);
  } else if (!upstreamDownNow && tray?.current() === 'upstream-down') {
    tray.setState('idle');
  }
}

function wireBridgeToUi(): void {
  bridge.onStateChange((status) => {
    daemonConnected = status.state === 'connected';
    if (!daemonConnected) {
      // Nothing is known about the daemon until it talks again.
      upstreamDownNow = false;
      scrambleVaultIds = new Set();
    } else {
      void bridge
        .request<DaemonStatus>({ op: 'status' })
        .then((res) => {
          if (daemonConnected && res.ok && res.data) applyDaemonStatus(res.data);
        })
        .catch(() => undefined); // the next heartbeat repairs it
    }
    const next = trayStateFor(status);
    if (next === 'idle') {
      const rest = restingTrayState();
      tray?.setState(rest.state, rest.detail);
    } else {
      tray?.setState(next, status.lastError ?? '');
    }
    pushToRenderer(PUSH_CHANNELS.connectionState, status);
  });

  bridge.onEvent((event) => {
    pushToRenderer(PUSH_CHANNELS.daemonEvent, event);
    switch (event.type) {
      case 'sync.progress': {
        const phase = event.progress.phase;
        if (phase === 'transferring' || phase === 'checking' || phase === 'queued') {
          tray?.setState('syncing', event.progress.currentFile ?? '');
        } else if (phase === 'error') {
          // A job that was already in flight when Scramble went down fails with the outage; that is
          // not "Attention needed", it is the outage the tray already says.
          if (upstreamDownNow && scrambleVaultIds.has(event.progress.vaultId)) {
            tray?.setState('upstream-down', upstreamDownDetail);
          } else {
            tray?.setState('error', 'A sync job failed');
          }
        } else if (phase === 'conflict') {
          // ADR-0005: a conflict is terminal-until-resolved and must be visible, never auto-picked.
          tray?.setState('error', 'Conflicts need your decision');
        } else if (phase === 'blocked') {
          // Was falling into the `else` below, so the tray said "Idle — everything in sync" while
          // the dashboard said "Waiting on you". Reported from a screenshot, 2026-07-27.
          tray?.setState('attention', 'A folder needs an upload-allowance decision');
        } else {
          const rest = restingTrayState();
          tray?.setState(rest.state, rest.detail);
        }
        break;
      }
      case 'conflict.new':
        tray?.setState('error', 'Conflicts need your decision');
        break;
      case 'status':
        applyDaemonStatus(event.status);
        break;
      case 'bridge.status':
        upstreamDownNow = event.bridge.condition === 'upstream-down';
        upstreamDownDetail = upstreamDownNow ? (event.bridge.lastError ?? '') : '';
        if (upstreamDownNow) {
          // Scramble's own API is down, not this device — say so instead of "Attention needed".
          bridgeFaultOnTray = true;
          tray?.setState('upstream-down', upstreamDownDetail);
        } else if (!event.bridge.healthy) {
          bridgeFaultOnTray = true;
          tray?.setState('error', event.bridge.lastError ?? 'Bridge unhealthy');
        } else if (bridgeFaultOnTray) {
          // Recovery used to reach the tray only via a later `sync.progress`, so a bridge that came
          // back (or Scramble returning) left "Attention needed" up until the next sync happened to
          // start. A held folder re-asserts itself on the next `status` heartbeat.
          bridgeFaultOnTray = false;
          tray?.setState('idle');
        }
        break;
      default:
        break;
    }
  });
}

if (gotTheLock) {
  app.setAppUserModelId(APP_ID);

  app.on('second-instance', () => {
    showWindow();
  });

  // Applied to EVERY WebContents the app ever creates, not just the main window.
  app.on('web-contents-created', (_event, contents) => {
    hardenWebContents(contents, isAppUrl);
  });

  void app.whenReady().then(async () => {
    lockDownSession(session.defaultSession);
    ensureAutostartOnLaunch();
    if (devServerUrl === undefined) {
      // In dev the CSP comes from the `<meta>` tag the Vite plugin injects (it has to allow the dev
      // server + HMR websocket); in production it is additionally a real response header.
      applyCspHeader(session.defaultSession, PROD_CSP);
    }

    tray = new TrayController({
      openDashboard: () => navigate('dashboard'),
      openSettings: () => navigate('settings'),
      openConflicts: () => navigate('conflicts'),
      syncNow: () => void syncEverything(),
      setPaused,
      toggleWindow,
      quit: () => {
        isQuitting = true;
        app.quit();
      },
    });
    tray.create();

    registerIpcHandlers({
      bridge,
      connections,
      updates,
      isPaused: () => paused,
      setPaused,
      reconnect: () => bridge.connect(),
      ensureLocalDaemon: () => localDaemon.start(),
    });

    wireBridgeToUi();
    updates.onStateChange((state) => pushToRenderer(PUSH_CHANNELS.updateState, state));

    // Own a local daemon child ALWAYS — the desktop-user counterpart to the systemd `--user` unit
    // (see localDaemon.ts). `false` means dev-mode couldn't find a built `packages/daemon/dist`;
    // `bridge.connect()` below still runs and reports "Unreachable" honestly rather than hanging.
    //
    // **Deliberately NOT gated on `connections.load().mode === 'local'` any more.** That gate
    // conflated two unrelated things — *which* daemon this window drives, and whether THIS machine
    // keeps syncing and backing itself up — so pointing the GUI at another device silently stopped
    // the local machine's own work. Found live 2026-09-07: workstation had `protection: 'none'` and zero
    // restore points after weeks of seeding, because the window had been left on a reference Linux install and the
    // daemon that runs workstation's own `restic backup` was therefore never started. That is precisely
    // the failure the machine-backup docs call out as the worst kind — "a machine that has silently
    // stopped backing itself up is invisible until the day it is needed" — and it was caused by
    // looking at a different device.
    //
    // The pause switches that DO exist stay the way to stop work on purpose: `MachineBackup.enabled`
    // per machine, `autoSyncEnabled` for folder syncs. Neither of them is "which device is on
    // screen".
    //
    // NOT awaited, and that matters now that it is unconditional: `start()` probes for an existing
    // daemon and, finding none, spawns one and polls for its socket for up to 15 s. Awaiting it
    // used to be free because it only ran in `local` mode, where the window has nothing to show
    // until that daemon answers anyway. Unconditional and awaited, it would delay the window by up
    // to 15 s on every cold start for exactly the users who are driving a REMOTE daemon and do not
    // need the local one to have finished starting.
    void localDaemon.start().then((started) => {
      if (!started) console.warn('[local-daemon] no local daemon running and none could be started');
    });

    mainWindow = createWindow();
    await bridge.connect();
    // After the window exists and the bridge is up: the first check is fire-and-forget, and
    // `install()` needs a live bridge to drain the daemon through.
    updates.start();

    app.on('activate', () => {
      // macOS: clicking the dock icon with no windows open brings the dashboard back.
      if (BrowserWindow.getAllWindows().length === 0) showWindow();
    });
  });

  // The tray is the app: closing the last window must NOT quit, on any platform.
  app.on('window-all-closed', () => {
    /* intentionally empty */
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('will-quit', (event) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    event.preventDefault();
    void (async () => {
      unregisterIpcHandlers();
      updates.dispose();
      bridge.dispose();
      tray?.destroy();
      tray = undefined;
      await localDaemon.stop();
      app.exit(0);
    })();
  });
}
