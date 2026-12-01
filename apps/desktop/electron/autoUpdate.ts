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
 * On the auto platforms `install()` downloads, then drains THIS machine's own daemon through the very
 * same `daemon.shutdown` control op the "Restart daemon (safe)" button uses, waits for it to actually
 * be gone, stops the supervisor from respawning it, and only then calls `quitAndInstall()`. Four
 * parts, each load-bearing:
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
 *  - **It is the LOCAL daemon in EVERY connection mode.** `main.ts` starts a local daemon
 *    unconditionally and force-stops it on quit, so an update restarts it even while the window is
 *    pointed at another device. Both the drain and the quiet-moment check therefore talk to the local
 *    socket directly (`DaemonBridge.requestLocal`), never to `bridge.request`, which follows the
 *    window's connection. (An earlier version skipped the drain for a `tailscale` connection on the
 *    reasoning that "there is no local daemon of this app's to protect" — it was wrong, and would have
 *    force-killed a running local machine backup.) The remote daemon is never touched: updating this
 *    window is no reason to drain someone else's machine.
 *  - **A silent daemon is a live daemon.** `requestLocal` keeps "nothing is listening" (`absent`)
 *    apart from "it did not answer" (`silent`); only the former counts as exited.
 *
 * If `quitAndInstall()` returns and the process is still here a minute later, the installer never
 * started — and the daemon has already been drained and its supervisor latched. {@link
 * AutoUpdateController.#recoverFromStalledInstall} starts the daemon again rather than leave the
 * machine unprotected until someone notices.
 *
 * ## Automatic installs at a quiet moment (`autoInstall`, default on)
 *
 * Where installing is `auto`, the updater does not wait to be asked. `update-available` starts the
 * download; once it is down the controller looks once a minute for a good moment
 * (`updateGate.ts`: nothing transferring, nobody at the window) and, after two quiet looks in a row,
 * calls the same `install()` — so the drain above is the ONLY way an unattended swap happens, never
 * `autoInstallOnAppQuit` (which would skip it). Three details that only make sense together:
 *
 *  - **Silent.** The NSIS installer is assisted (`oneClick: false`); `quitAndInstall()` without
 *    arguments opens its wizard. Every install here passes `isSilent`.
 *  - **Coming back without a UAC click.** The exe is `requireAdministrator`, and NSIS relaunches
 *    the app as the unelevated user, which prompts. Unattended there is nobody to click, so
 *    `updateRelaunch.ts` brings the app back through the logon Scheduled Task instead.
 *  - **Quiet on failure.** An unattended attempt that fails (a drain that will not finish) goes back
 *    to `downloaded`, no error banner, and is retried after 30 minutes. A user's own click still
 *    reports its error.
 *  - **One try per version per day.** The attempt is recorded (`update-prefs.json`) before the
 *    installer is handed over. An installer that "succeeds" without actually replacing the app would
 *    otherwise be found again by the next check and run every few minutes for ever, restarting the
 *    app and its daemon each time. After a recorded attempt the update waits for the user's own
 *    "Restart to update" — or for the next day's one retry.
 *
 * Turning it off restores the old behaviour exactly: check, announce, wait for "Restart to update".
 * It was not on before 2026-11-16, when the owner asked for it; the earlier "downloading is an
 * explicit act" rule (a metered link should not fetch an installer unasked) now lives in this
 * switch instead of being unconditional.
 */
import type { DaemonStatus } from '@lowscramble/ipc';
import { BrowserWindow, app, powerMonitor } from 'electron';
// electron-updater ships as CommonJS with no statically-analysable named exports, so Node's ESM
// loader cannot provide `autoUpdater` as a named import (this package is `"type": "module"`). The
// named form type-checks fine — the .d.ts declares it — and then throws at runtime in the PACKAGED
// app only, where neither `tsc` nor `electron-vite build` ever looks. Default-import + destructure
// is electron-updater's own documented ESM workaround.
import electronUpdater from 'electron-updater';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { UpdateState, UpdateStatus } from './bridge-api.js';
import type { DaemonBridge } from './daemon.js';
import { openExternalSafely, RELEASES_URL } from './security.js';
import { userDataPath } from './paths.js';
import { parseFeedUrl } from './updateFeed.js';
import { WIN_TASK_NAME, windowsTaskExists } from './autostart.js';
import { judgeGoodMoment, type DaemonLook, type GoodMomentVerdict } from './updateGate.js';
import { startRelaunchHelper } from './updateRelaunch.js';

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
/** How often a downloaded update looks for a quiet moment (`updateGate.ts`). */
const QUIET_POLL_MS = 60_000;
/** Quiet looks in a row before an unattended install starts — about two minutes of calm. */
const QUIET_POLLS_REQUIRED = 2;
/** After an unattended install failed (e.g. a drain that would not finish), wait this long to retry. */
const UNATTENDED_RETRY_BACKOFF_MS = 30 * 60 * 1000;
/** One unattended attempt per version per this long — see "One try per version per day" above. */
const UNATTENDED_REATTEMPT_AFTER_MS = 24 * 60 * 60 * 1000;
/** One quiet-moment look at the local daemon must not hang on a daemon that is busy. */
const LOOK_TIMEOUT_MS = 5_000;
/**
 * How long after `quitAndInstall()` the process may still be alive before the install is written off.
 * A hand-over normally ends the process within a second or two; the daemon-drain is long finished.
 */
const QUIT_STALL_MS = 60_000;
/** How long a "the logon task exists" answer is trusted (it is a `schtasks` child process to ask). */
const TASK_CHECK_TTL_MS = 10 * 60 * 1000;
/** After the control socket closes, how long the daemon process itself gets to finish its teardown. */
const PROCESS_EXIT_WAIT_MS = 30_000;

/**
 * What the controller needs from the local daemon supervisor (`localDaemon.ts`). An interface so the
 * dependency is visible: a drain is only half an install, and stopping, restarting and "is anything
 * on its way up" are all of this machine's daemon, not of whichever one the window is connected to.
 */
export interface LocalDaemonHandle {
  /** An owned daemon child is up, starting, or waiting out a restart backoff. */
  readonly supervising: boolean;
  /** This app started the daemon behind the local socket (false: adopted - a unit, a manual run). */
  readonly owns: boolean;
  /** Start watching the owned child's exit BEFORE the shutdown is sent; call the result to wait. */
  watchExit(): (timeoutMs: number) => Promise<boolean>;
  start(): Promise<boolean>;
  stop(): Promise<void>;
}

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

/** The last unattended install this device started — see "One try per version per day". */
interface UnattendedAttempt {
  version: string;
  /** Epoch ms, taken just before the installer was handed over. */
  at: number;
}

interface UpdatePrefs {
  autoCheck: boolean;
  /** Download by itself and install at a quiet moment. Absent in files written before it existed. */
  autoInstall: boolean;
  unattendedAttempt?: UnattendedAttempt;
  /** A self-hosted feed (tailnet) used instead of the GitHub feed � see `updateFeed.ts`. */
  feedUrl?: string;
}

/**
 * Each field falls back to its own default (on) independently, so a file written before
 * `autoInstall` existed keeps the user's `autoCheck` choice and simply gains the new default.
 */
function loadPrefs(): UpdatePrefs {
  const prefs: UpdatePrefs = { autoCheck: true, autoInstall: true };
  try {
    const raw = readFileSync(userDataPath(PREFS_FILE), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null) {
      const p = parsed as Partial<Record<keyof UpdatePrefs, unknown>>;
      if (typeof p.autoCheck === 'boolean') prefs.autoCheck = p.autoCheck;
      if (typeof p.autoInstall === 'boolean') prefs.autoInstall = p.autoInstall;
      const feedUrl = parseFeedUrl(p.feedUrl);
      if (feedUrl !== undefined) prefs.feedUrl = feedUrl;
      const a = p.unattendedAttempt as Partial<UnattendedAttempt> | null | undefined;
      if (typeof a?.version === 'string' && typeof a.at === 'number' && Number.isFinite(a.at)) {
        prefs.unattendedAttempt = { version: a.version, at: a.at };
      }
    }
  } catch {
    // Missing or corrupt file — default on, same as any other first-run preference here.
  }
  return prefs;
}

/** Same write-then-rename shape as `connection.ts`'s persistence — a crash mid-write cannot corrupt it. */
function persistPrefs(prefs: UpdatePrefs): void {
  const target = userDataPath(PREFS_FILE);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${String(process.pid)}`;
  writeFileSync(tmp, `${JSON.stringify(prefs satisfies UpdatePrefs, null, 2)}\n`, {
    mode: 0o600,
  });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, target);
}

type InstallResult = { ok: boolean; error?: string };

export class AutoUpdateController {
  #autoCheck: boolean;
  #autoInstall: boolean;
  #feedUrl: string | undefined;
  /** What the preference file held, kept apart from the env override so persisting never writes the override. */
  #savedFeedUrl: string | undefined;
  #state: UpdateState;
  #recheckTimer: NodeJS.Timeout | undefined;
  /** Polls for a quiet moment while a downloaded update is waiting — see {@link #autoInstallTick}. */
  #quietTimer: NodeJS.Timeout | undefined;
  /** Consecutive quiet polls so far; the install fires at {@link QUIET_POLLS_REQUIRED}. */
  #quietPolls = 0;
  /** After an unattended install attempt failed, no further unattended attempt before this time. */
  #retryNotBefore = 0;
  /** Where electron-updater put the installer; the relaunch helper waits for that process. */
  #installerPath: string | undefined;
  /** The background download, while one is in flight — a second `update-available` must not start another. */
  #backgroundDownload: Promise<void> | undefined;
  /** A quiet-moment look is in progress (it awaits the daemon), so the next timer tick must not overlap it. */
  #judging = false;
  /** Consecutive looks at which a supervised local daemon was not (yet) listening. */
  #absentPolls = 0;
  /** The last reason a quiet-moment look said "not now" — logged when it CHANGES, not every minute. */
  #lastWaitReason: string | undefined;
  #unattendedAttempt: UnattendedAttempt | undefined;
  #taskCheck: { at: number; exists: boolean } | undefined;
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
  #installing: Promise<InstallResult> | undefined;

  /**
   * @param localDaemon This machine's own daemon supervisor. `stop()` latches its explicit-stop flag
   * so it stops respawning the daemon we just drained — called ONLY after the drain is confirmed
   * complete, see {@link AutoUpdateController.#doInstall}; `start()` undoes that when the installer
   * never took over; `supervising` tells the quiet-moment check whether a silent socket means
   * "starting" or "none".
   */
  constructor(
    private readonly bridge: DaemonBridge,
    private readonly localDaemon: LocalDaemonHandle,
  ) {
    const prefs = loadPrefs();
    this.#autoCheck = prefs.autoCheck;
    this.#autoInstall = prefs.autoInstall;
    this.#unattendedAttempt = prefs.unattendedAttempt;
    // The environment variable wins over the saved preference so a one-off override needs no file edit.
    this.#savedFeedUrl = prefs.feedUrl;
    this.#feedUrl = parseFeedUrl(process.env['LOWSCRAMBLE_UPDATE_FEED']) ?? prefs.feedUrl;
    this.#state = {
      status: 'idle',
      installCapability: installCapability(),
      autoInstall: this.#autoInstall,
    };

    // `autoDownload` stays off: whether and when to download is decided here (`#downloadInBackground`
    // when the user has chosen automatic updates, `install()` otherwise), never by the library's own
    // default, so a user who turned automatic installs off never has an installer fetched behind
    // their back.
    autoUpdater.autoDownload = false;
    // A silent swap on quit is exactly the mid-sync binary swap ADR-0013 exists to prevent — the
    // drain has to run first, and it can only run while the app is still alive to drive it.
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.logger = console;
    // Without a self-hosted feed the library keeps the GitHub feed baked in by electron-builder.
    if (this.#feedUrl !== undefined) autoUpdater.setFeedURL({ provider: 'generic', url: this.#feedUrl });

    autoUpdater.on('checking-for-update', () => this.#setState({ status: 'checking' }));
    autoUpdater.on('update-available', (info) => {
      this.#setState({ status: 'available', version: info.version });
      void this.#downloadInBackground();
    });
    autoUpdater.on('update-not-available', () => this.#setState({ status: 'not-available' }));
    autoUpdater.on('download-progress', (p) =>
      this.#setState({ status: 'downloading', progressPercent: Math.round(p.percent) }),
    );
    autoUpdater.on('update-downloaded', (info) => {
      this.#installerPath = info.downloadedFile;
      this.#setState({ status: 'downloaded', version: info.version });
      this.#watchForQuietMoment();
    });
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
    this.#state = {
      ...patch,
      installCapability: installCapability(),
      autoInstall: this.#autoInstall,
    };
    for (const cb of this.#listeners) cb(this.#state);
  }

  getAutoCheck(): boolean {
    return this.#autoCheck;
  }

  setAutoCheck(enabled: boolean): boolean {
    this.#autoCheck = enabled;
    this.#persist();
    if (enabled) this.#schedulePeriodicChecks();
    else this.#stopPeriodicChecks();
    return this.#autoCheck;
  }

  getAutoInstall(): boolean {
    return this.#autoInstall;
  }

  /**
   * Switching it ON while an update is already known acts on it straight away (download, or start
   * waiting for a quiet moment); switching it OFF stops the waiting and leaves any already
   * downloaded installer for the explicit "Restart to update" button.
   */
  setAutoInstall(enabled: boolean): boolean {
    this.#autoInstall = enabled;
    this.#persist();
    // Re-publish the current state so the renderer's copy of the preference follows.
    this.#state = { ...this.#state, autoInstall: enabled };
    for (const cb of this.#listeners) cb(this.#state);
    if (enabled) {
      if (this.#state.status === 'available') void this.#downloadInBackground();
      else if (this.#state.status === 'downloaded') this.#watchForQuietMoment();
    } else {
      this.#stopWatchingForQuietMoment();
    }
    return this.#autoInstall;
  }

  #persist(): void {
    persistPrefs({
      autoCheck: this.#autoCheck,
      autoInstall: this.#autoInstall,
      ...(this.#unattendedAttempt !== undefined ? { unattendedAttempt: this.#unattendedAttempt } : {}),
      // Saved as given so a preference the user wrote is never lost by an unrelated toggle.
      ...(this.#savedFeedUrl !== undefined ? { feedUrl: this.#savedFeedUrl } : {}),
    });
  }

  /** Whether this device may update itself unattended: chosen, supported, and a real install. */
  #unattendedAllowed(): boolean {
    return (
      this.#autoInstall && installCapability() === 'auto' && app.isPackaged && this.#canComeBack()
    );
  }

  /**
   * Can the app return by itself after an unattended swap? On Windows only through the logon
   * Scheduled Task (no UAC click is possible); without it (launch-at-login off) an unattended
   * install would leave the machine with no app and no daemon until someone logs in and clicks.
   */
  #canComeBack(): boolean {
    if (process.platform !== 'win32') return true;
    const now = Date.now();
    if (this.#taskCheck === undefined || now - this.#taskCheck.at > TASK_CHECK_TTL_MS) {
      this.#taskCheck = { at: now, exists: windowsTaskExists() };
    }
    return this.#taskCheck.exists;
  }

  /** An unattended install of this very version was handed over less than a day ago. */
  #triedRecently(): boolean {
    const a = this.#unattendedAttempt;
    return (
      a !== undefined &&
      a.version === this.#state.version &&
      Date.now() - a.at < UNATTENDED_REATTEMPT_AFTER_MS
    );
  }

  /** Called once at startup. A startup check must never block window creation. */
  start(): void {
    if (!this.#autoCheck) return;
    void this.checkNow();
    this.#schedulePeriodicChecks();
  }

  dispose(): void {
    this.#stopPeriodicChecks();
    this.#stopWatchingForQuietMoment();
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
    // A version that is already downloaded (or downloading, or being installed) needs no second
    // look: re-checking would replay `available` → `downloading` → `downloaded`, and with them the
    // "ready to install" toast, every four hours for as long as the update waits for a quiet moment.
    if (
      this.#installing !== undefined ||
      this.#backgroundDownload !== undefined ||
      this.#state.status === 'downloaded' ||
      this.#state.status === 'downloading'
    ) {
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
   *
   * `unattended` is for this class's own quiet-moment installer and is deliberately NOT reachable
   * from the renderer (`handlers.ts` never forwards an argument): it changes how the app comes back
   * (without a UAC prompt nobody is there to click) and how a failure is reported (quietly).
   */
  async install(options: { unattended?: boolean } = {}): Promise<InstallResult> {
    if (this.#installing) return this.#installing;
    this.#installing = this.#doInstall(options.unattended === true);
    try {
      return await this.#installing;
    } finally {
      this.#installing = undefined;
    }
  }

  /**
   * Download in the background when the user chose automatic updates. Never throws: a failed
   * download is an `error` state like any other, and the next four-hourly check tries again.
   */
  async #downloadInBackground(): Promise<void> {
    if (!this.#unattendedAllowed() || this.#backgroundDownload !== undefined) return;
    this.#backgroundDownload = (async () => {
      try {
        this.#setState({
          status: 'downloading',
          progressPercent: 0,
          ...(this.#state.version !== undefined ? { version: this.#state.version } : {}),
        });
        await autoUpdater.downloadUpdate();
      } catch (err) {
        this.#setState({
          status: 'error',
          error: describeFeedError(err instanceof Error ? err.message : 'Update download failed.'),
        });
      }
    })();
    try {
      await this.#backgroundDownload;
    } finally {
      this.#backgroundDownload = undefined;
    }
  }

  #watchForQuietMoment(): void {
    if (!this.#unattendedAllowed() || this.#quietTimer !== undefined) return;
    this.#quietPolls = 0;
    this.#absentPolls = 0;
    this.#lastWaitReason = undefined;
    this.#quietTimer = setInterval(() => void this.#autoInstallTick(), QUIET_POLL_MS);
    this.#quietTimer.unref();
  }

  #stopWatchingForQuietMoment(): void {
    if (this.#quietTimer) clearInterval(this.#quietTimer);
    this.#quietTimer = undefined;
    this.#quietPolls = 0;
  }

  /**
   * One look at whether now is a good moment (`updateGate.ts`). The install fires only after
   * {@link QUIET_POLLS_REQUIRED} quiet looks IN A ROW, a minute apart: a single quiet reading can be
   * the gap between one scheduled job finishing and the next starting.
   */
  async #autoInstallTick(): Promise<void> {
    if (this.#state.status !== 'downloaded' || !this.#unattendedAllowed()) {
      this.#stopWatchingForQuietMoment();
      return;
    }
    if (this.#installing !== undefined || this.#judging || Date.now() < this.#retryNotBefore) return;
    if (this.#triedRecently()) {
      this.#noteWaiting('an unattended install of this version was already tried today — use "Restart to update"');
      return;
    }
    this.#judging = true;
    try {
      const verdict = await this.#judgeGoodMoment();
      if (!verdict.ok) {
        this.#quietPolls = 0;
        this.#noteWaiting(verdict.reason);
        return;
      }
      this.#lastWaitReason = undefined;
      this.#quietPolls += 1;
      if (this.#quietPolls < QUIET_POLLS_REQUIRED) return;
      this.#quietPolls = 0;
    } finally {
      this.#judging = false;
    }
    console.log('[update] a quiet moment — installing now');
    await this.install({ unattended: true });
  }

  /** Say why an update that is ready is not installing — once per reason, so a day of waiting is a few lines. */
  #noteWaiting(reason: string): void {
    if (reason === this.#lastWaitReason) return;
    this.#lastWaitReason = reason;
    console.log(`[update] ${this.#state.version ?? 'update'} is ready; not installing yet: ${reason}`);
  }

  /**
   * One look at THIS machine's daemon — see `updateGate.ts` ("Which daemon") for why it is never the
   * one the window is connected to — plus the window and the keyboard.
   */
  async #judgeGoodMoment(): Promise<GoodMomentVerdict> {
    const reply = await this.bridge.requestLocal<DaemonStatus>({ op: 'status' }, LOOK_TIMEOUT_MS);
    let daemon: DaemonLook;
    if (reply.kind === 'answered' && reply.response.ok && reply.response.data !== undefined) {
      daemon = { kind: 'status', status: reply.response.data };
    } else if (!this.localDaemon.owns && reply.kind !== 'absent') {
      daemon = { kind: 'foreign' };
    } else if (reply.kind === 'absent') {
      daemon = { kind: 'absent', supervised: this.localDaemon.supervising };
    } else {
      // No answer in time, or an answer that is an error: something is there and not reporting.
      daemon = { kind: 'silent' };
    }
    this.#absentPolls = daemon.kind === 'absent' && daemon.supervised ? this.#absentPolls + 1 : 0;
    return judgeGoodMoment({
      daemon,
      absentPolls: this.#absentPolls,
      windowVisible: BrowserWindow.getAllWindows().some(
        (w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized(),
      ),
      systemIdleSeconds: powerMonitor.getSystemIdleTime(),
    });
  }

  /**
   * A failed install. Interactive: an `error` state the user sees. Unattended: nothing the user did
   * went wrong and nobody is there to read it, so the update simply goes back to waiting (`downloaded`)
   * and the next attempt is held off for {@link UNATTENDED_RETRY_BACKOFF_MS} — a daemon that cannot
   * finish draining must not be asked again every minute.
   */
  #failInstall(message: string, unattended: boolean): InstallResult {
    if (unattended) {
      console.warn(`[update] unattended install did not go through: ${message}`);
      this.#retryNotBefore = Date.now() + UNATTENDED_RETRY_BACKOFF_MS;
      this.#setState({
        status: 'downloaded',
        ...(this.#state.version !== undefined ? { version: this.#state.version } : {}),
      });
      this.#watchForQuietMoment();
    } else {
      this.#setState({ status: 'error', error: message });
    }
    return { ok: false, error: message };
  }

  async #doInstall(unattended: boolean): Promise<InstallResult> {
    if (this.#state.installCapability === 'manual') {
      await openExternalSafely(RELEASES_URL);
      return { ok: true };
    }

    let drained = false;
    try {
      // The setting can be switched off between the quiet-moment look and here (the download above
      // may take a while). Honour it BEFORE the drain: after it, backing out means restarting the
      // daemon we just stopped.
      if (unattended && !this.#unattendedAllowed()) {
        return { ok: false, error: 'Automatic installs were turned off.' };
      }
      // A background download that is still running must finish first — a second
      // `downloadUpdate()` alongside it would fetch the same installer twice.
      if (this.#backgroundDownload !== undefined) await this.#backgroundDownload;
      if (this.#state.status !== 'downloaded') {
        this.#setState({ status: 'downloading', progressPercent: 0 });
        await autoUpdater.downloadUpdate();
      }
      if (unattended && !this.#unattendedAllowed()) {
        return { ok: false, error: 'Automatic installs were turned off.' };
      }

      if (unattended) {
        // The moment may have passed during a long download: look again right before the drain.
        const verdict = await this.#judgeGoodMoment();
        if (!verdict.ok) return this.#failInstall(`No longer a good moment: ${verdict.reason}`, true);
      }

      if (!(await this.#drainLocalDaemon())) {
        // Refuse rather than install anyway - and leave the supervisor alone, so a daemon that is
        // merely slow keeps being supervised instead of being quietly abandoned.
        return this.#failInstall(
          'The local daemon has not finished draining yet — try again shortly.',
          unattended,
        );
      }
      drained = true;

      if (unattended) {
        // Recorded BEFORE the hand-over: the process may not survive to record it afterwards. If it
        // cannot be recorded (the write throws) the one-try-a-day bound cannot hold, so the catch
        // below restarts the daemon and nothing is installed.
        this.#unattendedAttempt = { version: this.#state.version ?? 'unknown', at: Date.now() };
        this.#persist();
      }
      await this.#quitAndInstall(unattended);
      // Reached only when the process did NOT go away - see #recoverFromStalledInstall.
      return await this.#recoverFromStalledInstall(unattended);
    } catch (err) {
      // Past the drain the daemon is gone and its supervisor latched: any failure from here on must
      // bring it back, or the machine stops syncing until someone notices.
      if (drained) await this.#restartLocalDaemon();
      return this.#failInstall(err instanceof Error ? err.message : 'Update install failed.', unattended);
    }
  }

  async #restartLocalDaemon(): Promise<void> {
    // A hand-over that did not happen leaves this instance running: take the lock back.
    app.requestSingleInstanceLock();
    try {
      if (!(await this.localDaemon.start())) console.warn('[update] the local daemon did not come back up');
    } catch (err) {
      console.warn('[update] could not restart the local daemon:', err);
    }
  }

  /**
   * Drain THIS machine's daemon and latch its supervisor. Returns whether it is now safe to swap the
   * binary; `false` means a daemon is still alive (or did not answer) and nothing was changed.
   *
   * The daemon in question is the local one in every connection mode — see the module doc.
   */
  async #drainLocalDaemon(): Promise<boolean> {
    // A daemon this app did not start (a systemd unit, a manual run) is not ours to stop and survives
    // the swap untouched: nothing to drain.
    if (!this.localDaemon.owns) return true;
    // Registered BEFORE the shutdown is sent: the socket closing is not the process ending - the
    // daemon still stops its engines, rclone and the bridge after it - and latching the supervisor
    // terminates a still-running child (forcefully on Windows).
    const processExited = this.localDaemon.watchExit();
    const drain = await this.bridge.requestLocal<{ accepted: boolean }>(
      { op: 'daemon.shutdown', timeoutMs: DRAIN_TIMEOUT_MS },
      DRAIN_TIMEOUT_MS + DRAIN_WAIT_SLACK_MS,
    );
    if (drain.kind === 'silent') return false; // listening, not answering: alive
    if (drain.kind === 'answered') {
      if (!drain.response.ok) return false;
      if (!(await this.#waitForDaemonExit(DRAIN_TIMEOUT_MS))) return false;
    }
    // Socket gone - now the process itself. A voluntary exit is respawned by the supervisor within
    // ~500 ms; the replacement is at most a few hundred ms old and far from running a transfer when
    // `stop()` below terminates it.
    if (!(await processExited(PROCESS_EXIT_WAIT_MS))) return false;
    await this.localDaemon.stop();
    return true;
  }

  /**
   * Hand over to the installer. ALWAYS silent: the NSIS installer is assisted (`oneClick: false`), so
   * a bare `quitAndInstall()` opens its wizard — the "installer by hand" this exists to get rid of.
   *
   * What brings the app back differs by who is there:
   *  - A user who clicked "Restart" is at the screen, so the installer relaunches the app itself
   *    (`--force-run`). On Windows that launch raises a UAC prompt (the exe is
   *    `requireAdministrator`), which they are right there to click.
   *  - An unattended install must NOT depend on that click — see `updateRelaunch.ts`. On Windows a
   *    helper runs the logon Scheduled Task once the installer is done. If it cannot be started (no
   *    task because the user turned launch-at-login off, an odd installer name, WMI refusing) the
   *    installer's own relaunch is the fallback: a prompt that may go unanswered beats an app that
   *    never comes back.
   *
   * Returns after the stall window with the process still alive — a successful hand-over ends it.
   */
  async #quitAndInstall(unattended: boolean): Promise<void> {
    let installerRelaunches = true;
    if (unattended && process.platform === 'win32') {
      // No `--force-run` fallback: it raises a UAC prompt nobody is there to click. Failing here
      // (before the hand-over) restarts the daemon and retries later.
      if (
        this.#installerPath === undefined ||
        !(await startRelaunchHelper(this.#installerPath, WIN_TASK_NAME))
      ) {
        throw new Error('Could not arrange for the app to come back after the update.');
      }
      installerRelaunches = false;
    }
    // The installer closes this instance; a held single-instance lock must not make the relaunched
    // one quit as "already running".
    app.releaseSingleInstanceLock();
    autoUpdater.quitAndInstall(true, installerRelaunches);
    await new Promise((resolve) => setTimeout(resolve, QUIT_STALL_MS));
  }

  /**
   * `quitAndInstall()` did not end this process within {@link QUIT_STALL_MS}: the installer never
   * took over (it could not be spawned, say). By now the daemon is drained and its supervisor
   * latched, so without this the machine would sit with no daemon — no sync, no backup — until
   * someone noticed. Start it again and report the failure like any other.
   */
  async #recoverFromStalledInstall(unattended: boolean): Promise<InstallResult> {
    console.warn('[update] the installer did not take over; restarting the local daemon');
    await this.#restartLocalDaemon();
    return this.#failInstall(
      'The installer did not start — the app was not updated. Restart the app and try again.',
      unattended,
    );
  }

  /**
   * Polls `status` on the LOCAL socket until nothing is listening any more (the daemon exited) or
   * time runs out.
   *
   * Returns whether it actually CONFIRMED the exit — only `absent` counts. A timeout, an answer, or
   * a connection that is up but silent (a daemon busy tearing down) is all "still alive": proceeding
   * to `quitAndInstall()` on any of them tears down a daemon whose teardown is merely slow, which is
   * the one thing this whole sequence exists to prevent.
   */
  async #waitForDaemonExit(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs + DRAIN_WAIT_SLACK_MS;
    while (Date.now() < deadline) {
      const reply = await this.bridge.requestLocal({ op: 'status' }, LOOK_TIMEOUT_MS);
      if (reply.kind === 'absent') return true;
      await new Promise((resolve) => setTimeout(resolve, DRAIN_POLL_MS));
    }
    return false;
  }
}
