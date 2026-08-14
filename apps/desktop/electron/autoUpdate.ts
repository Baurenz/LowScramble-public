/**
 * Auto-update via `electron-updater`, reading the GitHub Releases feed configured in
 * `electron-builder.yml`'s `publish` block (this repo — no token needed to check, since public
 * release assets are anonymously readable).
 *
 * **Checking is identical on every platform** — `autoUpdater.checkForUpdates()` just reads the
 * provider's feed file and compares versions, regardless of whether this platform can actually
 * self-install. That uniform check is what powers the "you always know what's up" notification.
 *
 * **Installing is platform-gated**, because only some packaging targets can safely self-replace:
 *  - **Windows (NSIS)** and **Linux running as the AppImage** (`process.env.APPIMAGE` set — a
 *    `.deb` install has no such env var): full auto. `install()` downloads, then — if this device
 *    owns a local daemon (`connection mode === 'local'`) — drains it first via the same
 *    `daemon.shutdown` control op the "Restart daemon (safe)" button uses (ADR-0013), waits for it
 *    to actually exit, and only then calls `autoUpdater.quitAndInstall()`. A remote-controlled
 *    (`tailscale` mode) connection has no local daemon of this app's own to protect, so it skips
 *    straight to quitAndInstall.
 *  - **macOS** (unsigned — `electron-builder.yml`'s `mac.identity: null` — Gatekeeper and
 *    Squirrel.Mac both refuse to apply an update to an unsigned app; this is a hard functional
 *    block, not friction) and **Linux `.deb` installs** (`electron-updater` has no update
 *    mechanism for `.deb` at all): `install()` just opens the GitHub release page for a manual
 *    download.
 */
import { app } from 'electron';
// electron-updater ships as CommonJS with no statically-analyzable named exports, so Node's
// ESM loader can't provide `autoUpdater` as a named import (this project is `"type": "module"`) —
// it type-checks fine (the .d.ts declares named exports) but throws at actual runtime, caught only
// by launching the packaged app for real. Default-import + destructure is electron-updater's own
// documented workaround for ESM consumers.
import electronUpdater from 'electron-updater';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { UpdateState, UpdateStatus } from './bridge-api.js';
import type { ConnectionStore } from './connection.js';
import type { DaemonBridge } from './daemon.js';
import { openExternalSafely } from './security.js';
import { userDataPath } from './paths.js';

const { autoUpdater } = electronUpdater;

const PREFS_FILE = 'update-prefs.json';
const RELEASES_URL = 'https://github.com/Baurenz/LowScramble-public/releases/latest';
const RECHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** Matches the daemon's own default for `daemon.shutdown` (ADR-0013) — see `handlers.ts`. */
const DRAIN_TIMEOUT_MS = 120_000;

function installCapability(): 'auto' | 'manual' {
  if (process.platform === 'win32') return 'auto';
  if (process.platform === 'linux') return process.env['APPIMAGE'] !== undefined ? 'auto' : 'manual';
  return 'manual'; // darwin — unsigned, see module doc comment
}

interface UpdatePrefs {
  autoCheck: boolean;
}

function loadAutoCheck(): boolean {
  try {
    const raw = readFileSync(userDataPath(PREFS_FILE), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && typeof (parsed as Partial<UpdatePrefs>).autoCheck === 'boolean') {
      return (parsed as UpdatePrefs).autoCheck;
    }
  } catch {
    // Missing or corrupt file — default on, same as any other first-run preference here.
  }
  return true;
}

/** Same write-then-rename shape as `connection.ts`'s persistence — a crash mid-write can't corrupt it. */
function persistAutoCheck(enabled: boolean): void {
  const target = userDataPath(PREFS_FILE);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify({ autoCheck: enabled } satisfies UpdatePrefs, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, target);
}

export class AutoUpdateController {
  #autoCheck: boolean;
  #state: UpdateState = { status: 'idle', installCapability: installCapability() };
  #recheckTimer: NodeJS.Timeout | undefined;
  #listeners = new Set<(state: UpdateState) => void>();
  /** Serialises concurrent `install()` calls — a second caller joins the first instead of racing
   * it. Without this, the "Restart now" toast action and the Settings "Restart to update" button
   * could both fire, and the second call's `daemon.shutdown` would come back `accepted: false`
   * with nothing telling it to wait — proceeding straight to `quitAndInstall()` while the first
   * call's drain was still genuinely in flight. Same idiom as `DaemonBridge.connect()` and
   * `LocalDaemonSupervisor.start()` elsewhere in this app. */
  #installing: Promise<{ ok: boolean; error?: string }> | undefined;

  constructor(
    private readonly bridge: DaemonBridge,
    private readonly connections: ConnectionStore,
  ) {
    this.#autoCheck = loadAutoCheck();

    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.logger = console;

    autoUpdater.on('checking-for-update', () => this.#setState({ status: 'checking' }));
    autoUpdater.on('update-available', (info) => this.#setState({ status: 'available', version: info.version }));
    autoUpdater.on('update-not-available', () => this.#setState({ status: 'not-available' }));
    autoUpdater.on('download-progress', (p) =>
      this.#setState({ status: 'downloading', progressPercent: Math.round(p.percent) }),
    );
    autoUpdater.on('update-downloaded', (info) => this.#setState({ status: 'downloaded', version: info.version }));
    autoUpdater.on('error', (err) => this.#setState({ status: 'error', error: err.message }));
  }

  get state(): UpdateState {
    return this.#state;
  }

  onStateChange(cb: (state: UpdateState) => void): () => void {
    this.#listeners.add(cb);
    return () => this.#listeners.delete(cb);
  }

  #setState(patch: { status: UpdateStatus; version?: string; progressPercent?: number; error?: string }): void {
    this.#state = { ...patch, installCapability: installCapability() };
    for (const cb of this.#listeners) cb(this.#state);
  }

  getAutoCheck(): boolean {
    return this.#autoCheck;
  }

  setAutoCheck(enabled: boolean): boolean {
    this.#autoCheck = enabled;
    persistAutoCheck(enabled);
    if (enabled) this.#schedulePeriodicChecks();
    else this.#stopPeriodicChecks();
    return this.#autoCheck;
  }

  /** Called once at startup. A startup check must never block window creation. */
  start(): void {
    if (!this.#autoCheck) return;
    void this.checkNow();
    this.#schedulePeriodicChecks();
  }

  dispose(): void {
    this.#stopPeriodicChecks();
  }

  #schedulePeriodicChecks(): void {
    this.#stopPeriodicChecks();
    this.#recheckTimer = setInterval(() => void this.checkNow(), RECHECK_INTERVAL_MS);
  }

  #stopPeriodicChecks(): void {
    if (this.#recheckTimer) clearInterval(this.#recheckTimer);
    this.#recheckTimer = undefined;
  }

  async checkNow(): Promise<void> {
    if (!app.isPackaged) {
      // electron-updater has nothing to compare a dev checkout against — say so plainly instead of
      // letting it throw its own generic "not packaged" error.
      this.#setState({ status: 'error', error: 'Update checks only run in a packaged build.' });
      return;
    }
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      this.#setState({ status: 'error', error: err instanceof Error ? err.message : 'Update check failed.' });
    }
  }

  /**
   * "Restart to update" (auto platforms) or "Download" (manual platforms) — see the module doc
   * comment for the platform split and the drain-before-install sequencing. Concurrent calls join
   * the same in-flight attempt rather than racing it — see {@link AutoUpdateController.#installing}.
   */
  async install(): Promise<{ ok: boolean; error?: string }> {
    if (this.#installing) return this.#installing;
    this.#installing = this.#doInstall();
    try {
      return await this.#installing;
    } finally {
      this.#installing = undefined;
    }
  }

  async #doInstall(): Promise<{ ok: boolean; error?: string }> {
    if (this.#state.installCapability === 'manual') {
      await openExternalSafely(RELEASES_URL);
      return { ok: true };
    }

    try {
      if (this.#state.status !== 'downloaded') {
        this.#setState({ status: 'downloading', progressPercent: 0 });
        await autoUpdater.downloadUpdate();
      }

      if (this.connections.load().mode === 'local') {
        const drain = await this.bridge.request<{ accepted: boolean }>({
          op: 'daemon.shutdown',
          timeoutMs: DRAIN_TIMEOUT_MS,
        });
        // Wait whenever the request reached a daemon AT ALL — `accepted: false` still means SOME
        // shutdown (e.g. the "Restart daemon (safe)" button, fired independently) is already
        // draining it, and this process must not tear down out from under that drain either. Only
        // a request that never reached a daemon (`!drain.ok` — unreachable, nothing running to
        // interrupt) skips the wait.
        if (drain.ok) {
          const exited = await this.#waitForDaemonExit(DRAIN_TIMEOUT_MS);
          if (!exited) {
            const message = 'The local daemon has not finished draining yet — try again shortly.';
            this.#setState({ status: 'error', error: message });
            return { ok: false, error: message };
          }
        }
      }

      autoUpdater.quitAndInstall();
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Update install failed.';
      this.#setState({ status: 'error', error: message });
      return { ok: false, error: message };
    }
  }

  /**
   * Polls `status` until the control connection is gone (the daemon exited) or time runs out.
   * Returns whether it actually confirmed the exit — a caller must not treat a timeout the same as
   * a confirmed drain (that was finding #2 of this feature's pre-push security review: silently
   * proceeding to `quitAndInstall()` either way could tear down a daemon whose teardown is merely
   * slow, not stuck).
   */
  async #waitForDaemonExit(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs + 5_000; // slack past the daemon's own drain deadline
    while (Date.now() < deadline) {
      const res = await this.bridge.request({ op: 'status' });
      if (!res.ok) return true;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    return false;
  }
}
