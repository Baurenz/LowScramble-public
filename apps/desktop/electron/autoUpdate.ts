/**
 * Auto-update via `electron-updater`.
 *
 * ## Why the feed is the PUBLIC MIRROR, not this repo
 *
 * This repo is private. `electron-updater`'s GitHub provider reads a release feed over plain HTTPS
 * from inside the shipped app, so a feed on a private repo needs a GitHub token *in the client* —
 * and a token every installed copy carries is not a secret, it is a published credential with a
 * `repo` scope on the account. That is not a trade-off worth making for update convenience, so it
 * is not made: the feed points at the public mirror (`Baurenz/LowScramble-public`,
 * `electron-builder.yml`'s `publish` block), whose release assets are anonymously readable and need
 * no credential at all. Only the CI job that *creates* a release needs a token, and GitHub Actions
 * hands its own workflow one automatically.
 *
 * The mirror is also the right *build* to ship. `scripts/sync-to-public.sh` strips this repo's
 * personal references before anything lands there, so "installers are built from the mirror" makes
 * the sanitised tree the only thing that can ever reach a published binary — a property of the
 * pipeline rather than of somebody remembering. Releasing: `npm run release -- <version>`.
 *
 * ⚠ **The mirror must actually be public for any of this to work.** While it is private its
 * releases API answers 404 to an anonymous reader, which arrives here as an update *error* — see
 * {@link describeFeedError}, which turns that one case into a sentence naming the real cause
 * instead of an HTTP status.
 *
 * ## Checking is uniform, installing is platform-gated
 *
 * `checkForUpdates()` only reads the feed and compares versions, so every platform gets an honest
 * "up to date / update available" regardless of whether it can self-install. Installing is gated,
 * because only some packaging targets can safely replace themselves:
 *
 *  - **Windows (NSIS)** and **Linux running as the AppImage** (`process.env.APPIMAGE` is set; a
 *    `.deb` install has no such variable): full auto.
 *  - **macOS** (unsigned — `electron-builder.yml`'s `mac.identity: null`; Gatekeeper and
 *    Squirrel.Mac both refuse to apply an update to an unsigned app, a hard functional block rather
 *    than friction) and **Linux `.deb`** (`electron-updater` has no `.deb` mechanism at all):
 *    `install()` opens the release page for a manual download.
 *
 * ## An update never swaps the binary mid-sync (ADR-0013)
 *
 * On the auto platforms `install()` downloads, then — when this device owns a local daemon
 * (`connection mode === 'local'`) — drains it through the very same `daemon.shutdown` control op the
 * "Restart daemon (safe)" button uses, waits for it to actually be gone, stops the supervisor from
 * respawning it, and only then calls `quitAndInstall()`. Three parts, each load-bearing:
 *
 *  - **An unconfirmed drain is an ERROR, not a reason to install anyway.** A daemon whose teardown
 *    is merely slow must not be torn out from under a live transfer.
 *  - **The supervisor has to be stopped, and stopped AFTER the drain.** `LocalDaemonSupervisor`
 *    cannot tell a voluntary exit from a crash and respawns within ~500 ms — that is what makes the
 *    "Restart daemon (safe)" button restart anything, and it is also what would quietly undo this
 *    drain if nothing latched the supervisor's explicit-stop flag afterwards. Stopping it *before*
 *    the drain is not an option either: that path terminates the child, which on Windows is
 *    unconditionally forceful (`taskkill /T /F`) — precisely the mid-transfer kill ADR-0013 exists
 *    to avoid.
 *  - **A remote (`tailscale`) connection skips all of it.** There is no local daemon of this app's
 *    to protect, and draining someone else's machine to update this window would be wrong.
 */
import { app } from 'electron';
// electron-updater ships as CommonJS with no statically-analysable named exports, so Node's ESM
// loader cannot provide `autoUpdater` as a named import (this package is `"type": "module"`). The
// named form type-checks fine — the .d.ts declares it — and then throws at runtime in the PACKAGED
// app only, where neither `tsc` nor `electron-vite build` ever looks. Default-import + destructure
// is electron-updater's own documented ESM workaround.
import electronUpdater from 'electron-updater';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { UpdateState, UpdateStatus } from './bridge-api.js';
import type { ConnectionStore } from './connection.js';
import type { DaemonBridge } from './daemon.js';
import { openExternalSafely, RELEASES_URL } from './security.js';
import { userDataPath } from './paths.js';

const { autoUpdater } = electronUpdater;

const PREFS_FILE = 'update-prefs.json';
const RECHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** Matches the daemon's own default for `daemon.shutdown` (ADR-0013) — see `handlers.ts`. */
const DRAIN_TIMEOUT_MS = 120_000;
/**
 * How often the drain wait re-asks the daemon whether it is gone.
 *
 * Deliberately much shorter than the local daemon supervisor's restart backoff
 * (`SupervisedProcess`, `initialBackoffMs` 500 ms ± jitter). A voluntary `daemon.shutdown` exit is
 * indistinguishable from a crash to the supervisor — that auto-respawn is exactly what makes the
 * "Restart daemon (safe)" button restart anything — so the process is only *absent* for a few
 * hundred milliseconds. A one-second poll straddles that gap and reports a perfectly good drain as
 * "not finished yet", which would refuse essentially every install on the one platform that can do
 * them silently.
 */
const DRAIN_POLL_MS = 250;
/** Slack past the daemon's own drain deadline, so a drain that finishes exactly on time counts. */
const DRAIN_WAIT_SLACK_MS = 5_000;

function installCapability(): 'auto' | 'manual' {
  if (process.platform === 'win32') return 'auto';
  if (process.platform === 'linux') return process.env['APPIMAGE'] !== undefined ? 'auto' : 'manual';
  return 'manual'; // darwin — unsigned, see the module doc comment
}

/**
 * Turn the one update-check failure that is a *setup* problem into a sentence about the setup.
 *
 * An anonymous read of a private repo's releases API is a 404 — indistinguishable, at the HTTP
 * layer, from a repo that simply has no release yet, and both arrive here as "HttpError: 404".
 * Rendering that raw teaches the user to read update failures as noise, which is exactly the state
 * to avoid on the one mechanism whose job is telling them something is out of date. Every other
 * error (offline, TLS, a malformed feed) keeps its own message: those are transient or genuinely
 * unusual, and paraphrasing them would hide information.
 */
export function describeFeedError(message: string): string {
  if (!/\b404\b/.test(message)) return message;
  return (
    'No release feed found. Either no release has been published yet, or the release repository ' +
    'is still private — its assets have to be publicly readable for update checks to work.'
  );
}

interface UpdatePrefs {
  autoCheck: boolean;
}

function loadAutoCheck(): boolean {
  try {
    const raw = readFileSync(userDataPath(PREFS_FILE), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as Partial<UpdatePrefs>).autoCheck === 'boolean'
    ) {
      return (parsed as UpdatePrefs).autoCheck;
    }
  } catch {
    // Missing or corrupt file — default on, same as any other first-run preference here.
  }
  return true;
}

/** Same write-then-rename shape as `connection.ts`'s persistence — a crash mid-write cannot corrupt it. */
function persistAutoCheck(enabled: boolean): void {
  const target = userDataPath(PREFS_FILE);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${String(process.pid)}`;
  writeFileSync(tmp, `${JSON.stringify({ autoCheck: enabled } satisfies UpdatePrefs, null, 2)}\n`, {
    mode: 0o600,
  });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, target);
}

export class AutoUpdateController {
  #autoCheck: boolean;
  #state: UpdateState = { status: 'idle', installCapability: installCapability() };
  #recheckTimer: NodeJS.Timeout | undefined;
  readonly #listeners = new Set<(state: UpdateState) => void>();
  /**
   * Serialises concurrent `install()` calls — a second caller joins the first instead of racing it.
   *
   * Without this the "Restart now" toast action and the Settings "Restart to update" button could
   * both fire, and the second call's `daemon.shutdown` coming back `accepted: false` reads as
   * "nothing to wait for", walking straight into `quitAndInstall()` while the FIRST call's drain is
   * still genuinely protecting an in-flight transfer. Same idiom as `DaemonBridge.connect()` and
   * `LocalDaemonSupervisor.start()` elsewhere in this app.
   */
  #installing: Promise<{ ok: boolean; error?: string }> | undefined;

  /**
   * @param stopLocalDaemon Latch the local daemon supervisor's explicit-stop flag so it stops
   * respawning the daemon we just drained. Called ONLY after the drain is confirmed complete — see
   * {@link AutoUpdateController.#doInstall}.
   */
  constructor(
    private readonly bridge: DaemonBridge,
    private readonly connections: ConnectionStore,
    private readonly stopLocalDaemon: () => Promise<void>,
  ) {
    this.#autoCheck = loadAutoCheck();

    // Downloading is an explicit act, not a side effect of checking: it spends the user's bandwidth
    // (and on a metered link, their money) for something they may not want yet. `install()` does the
    // download when they ask for it.
    autoUpdater.autoDownload = false;
    // A silent swap on quit is exactly the mid-sync binary swap ADR-0013 exists to prevent — the
    // drain has to run first, and it can only run while the app is still alive to drive it.
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.logger = console;

    autoUpdater.on('checking-for-update', () => this.#setState({ status: 'checking' }));
    autoUpdater.on('update-available', (info) =>
      this.#setState({ status: 'available', version: info.version }),
    );
    autoUpdater.on('update-not-available', () => this.#setState({ status: 'not-available' }));
    autoUpdater.on('download-progress', (p) =>
      this.#setState({ status: 'downloading', progressPercent: Math.round(p.percent) }),
    );
    autoUpdater.on('update-downloaded', (info) =>
      this.#setState({ status: 'downloaded', version: info.version }),
    );
    autoUpdater.on('error', (err) =>
      this.#setState({ status: 'error', error: describeFeedError(err.message) }),
    );
  }

  get state(): UpdateState {
    return this.#state;
  }

  onStateChange(cb: (state: UpdateState) => void): () => void {
    this.#listeners.add(cb);
    return () => this.#listeners.delete(cb);
  }

  #setState(patch: {
    status: UpdateStatus;
    version?: string;
    progressPercent?: number;
    error?: string;
  }): void {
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
      // A dev checkout has no installed artefact to compare against — say so plainly rather than
      // letting electron-updater throw its own generic "not packaged" error into the UI.
      this.#setState({ status: 'error', error: 'Update checks only run in a packaged build.' });
      return;
    }
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      this.#setState({
        status: 'error',
        error: describeFeedError(err instanceof Error ? err.message : 'Update check failed.'),
      });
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
        // Wait whenever the request reached a daemon AT ALL. `accepted: false` still means SOME
        // shutdown is already draining it (the "Restart daemon (safe)" button, fired independently),
        // and this process must not tear down out from under that drain either. Only a request that
        // never reached a daemon (`!drain.ok` — nothing running, nothing to interrupt) skips it.
        if (drain.ok) {
          const exited = await this.#waitForDaemonExit(DRAIN_TIMEOUT_MS);
          if (!exited) {
            // Refuse rather than install anyway — and leave the supervisor alone, so a daemon that
            // is merely slow keeps being supervised instead of being quietly abandoned.
            const message = 'The local daemon has not finished draining yet — try again shortly.';
            this.#setState({ status: 'error', error: message });
            return { ok: false, error: message };
          }
          // The drain is DONE (the control connection went away, which only happens once the
          // process is gone). Now stop the supervisor from bringing it back: it treats a voluntary
          // exit as a crash and has a ~500 ms restart backoff, so by this point it may already have
          // spawned a replacement. Terminating that one is safe in a way terminating the drained
          // one would not have been — it is at most a few hundred milliseconds old, far short of
          // the seconds `Daemon.start()` needs to bring up the bridge and rclone before the
          // scheduler can launch any transfer at all. Idempotent: with no child alive this only
          // latches the flag.
          await this.stopLocalDaemon();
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
   *
   * Returns whether it actually CONFIRMED the exit. A timeout must never be treated as a completed
   * drain: proceeding to `quitAndInstall()` either way tears down a daemon whose teardown is merely
   * slow — which is the one thing this whole sequence exists to prevent.
   */
  async #waitForDaemonExit(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs + DRAIN_WAIT_SLACK_MS;
    while (Date.now() < deadline) {
      const res = await this.bridge.request({ op: 'status' });
      if (!res.ok) return true;
      await new Promise((resolve) => setTimeout(resolve, DRAIN_POLL_MS));
    }
    return false;
  }
}
