/**
 * The composition root: the one place where settings, secrets, vaults, the bridge, rclone, the
 * sync engine, the scheduler and the control API are wired into a running daemon.
 *
 * ## Start-up order, and why it is that order
 *
 * ```
 * config dir → SettingsStore → SecretStore → VaultManager → bridge → rclone → sync engine
 *            → scheduler → control server
 * ```
 *
 * Secrets before vaults, because a vault's *state* (`locked` / `unlocked` / `ciphertext-only`) is
 * a question about the keystore. The bridge before rclone, because every rclone remote is defined
 * relative to the bridge's URL. The control server **last**, so a client can never observe a
 * half-built daemon — but it is started even when the bridge is down or the account is logged out,
 * because "why is nothing syncing" is exactly the question the control API exists to answer.
 *
 * ## Degraded, not dead
 *
 * Almost nothing here is fatal. A missing Scramble session, an unreachable bridge, an rclone that
 * refuses to start: each becomes a `DaemonStatus.issues` entry and an activity line, and the
 * daemon keeps serving. The only genuinely fatal conditions are a keystore that cannot be opened
 * and a control socket that cannot be bound — without the first there are no keys to work with,
 * and without the second there is no way to tell anyone.
 *
 * ## Restarting rclone on unlock/lock
 *
 * rclone reads `RCLONE_CONFIG_*` once, at exec, so the set of remotes it knows is frozen at spawn.
 * Unlocking or locking a vault therefore restarts `rclone rcd` ({@link Daemon.applyRemotes}),
 * guarded by a fingerprint so an unrelated settings write does not churn the process. Sync jobs
 * are unaffected: they are one-shot CLI invocations carrying their own single-vault environment
 * (see {@link Daemon.resolveSyncTarget}), which is also why a locked vault's key is never present
 * in any long-lived process.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hostname, homedir } from 'node:os';
import {
  SettingsStore,
  VaultManager,
  createSecretStore,
  defaultBackend,
  ensureConfigRoot,
  configRoot,
  pairStateDir,
  resolveKeystorePassphrase,
  vaultStateDir,
  rclone as coreRclone,
  sync as coreSync,
  transport as coreTransport,
  diag as coreDiag,
} from '@lowscramble/core';
import type {
  ConfigPaths,
  FolderPair,
  SecretStore,
  Vault,
  VaultState,
} from '@lowscramble/core';
import {
  ControlServer,
  controlSocketPath,
  DEFAULT_TAILSCALE_PORT,
  tailscaleControlTarget,
  type ActivityEntry,
  type BridgeInfo,
  type ControlEvent,
  type ControlSocketTarget,
  type DaemonHealth,
  type DaemonStatus,
  type DeviceSettingsPatch,
  type FolderAddInput,
  type FolderPairStatus,
  type FolderPatch,
  type FsEntry,
  type PairHold,
  type QuotaChoice,
  type SyncConflict,
  type SyncPlanInfo,
  type UploadQuotaStatus,
  type VaultCreateInput,
  type VaultPatch,
  type VaultStatus,
  type VaultUiState,
} from '@lowscramble/ipc';
import { ActivityLog } from './activity.js';
import type { DaemonConfig } from './config.js';
import { ControlError } from './errors.js';
import { Coalescer, ProgressThrottle } from './events.js';
import { listDirectory, listRoots, type FsListResult } from './fsBrowse.js';
import { freeLoopbackPort } from './freePort.js';
import { createControlHandler } from './handler.js';
import type { Logger } from './logging.js';
import { mapBridge, mapConflict, mapPlan, mapProgress, mapVaultState } from './mapping.js';
import type { DaemonPorts } from './ports.js';
import { stripSecrets } from './sanitise.js';
import { resolveScrambleCliLauncher } from './scrambleCli.js';
import { ScrambleSession } from './session.js';
import { DAEMON_VERSION } from './version.js';

/** How long a built `DaemonStatus` may be reused before it is rebuilt. */
const STATUS_CACHE_MS = 1_000;
/** Minimum gap between two broadcast `status` events. */
const STATUS_EVENT_MS = 1_000;
/** Unconditional `status` broadcast interval, so a GUI that missed an event still converges. */
const STATUS_HEARTBEAT_MS = 30_000;
/** Bridge health wait during startup / after a restart. */
const BRIDGE_READY_MS = 20_000;
/** Minimum gap between two speed tests — each one spends real upload quota (ADR-0011). */
const SPEEDTEST_COOLDOWN_MS = 60_000;
/**
 * Smallest slice worth starting for a staged folder. Below it the pair waits for the window instead.
 *
 * Two reasons, and the second is the one that bites. A run of a few hundred megabytes still pays for
 * a full two-sided listing over the vendor bridge's single core (ADR-0011), so the overhead starts
 * to dominate what it actually moves. And the degenerate end of that — a budget at or below zero —
 * makes `buildBackupArgs` throw, which settles as a `precondition` failure, which takes the ordinary
 * backoff path: a folder behaving *exactly* as instructed would park itself after eight days.
 */
const MIN_STAGED_RUN_BYTES = 1_000_000_000;

export interface DaemonStartOptions {
  config: DaemonConfig;
  logger: Logger;
  /** Bearer token for the ADR-0007 TCP listener. Never read from argv (see `config.ts`). */
  token?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Called once, after a `daemon.shutdown` control request has finished draining and tearing
   * everything down, so the process wrapper (`index.ts`) can exit through its own existing
   * shutdown-timeout/kill-tree safety net rather than `Daemon` reaching for `process.exit` itself.
   */
  onRequestExit?: () => void;
}

export class Daemon implements DaemonPorts {
  readonly #config: DaemonConfig;
  readonly #log: Logger;
  readonly #env: NodeJS.ProcessEnv;
  readonly #token: string | undefined;
  readonly #paths: ConfigPaths;
  readonly #settings: SettingsStore;
  readonly #secrets: SecretStore;
  readonly #vaults: VaultManager;
  readonly #bridge: coreTransport.BridgeSupervisor;
  /** Optional download-only bridge farm — see `#baseRemoteInput` for how its proxy, when present,
   * takes over from `#bridge` as the URL every rclone remote points at. Gated behind
   * `SCRAMBLESYNC_DOWNLOAD_FARM_SIZE`; unset means both stay `undefined` and nothing about today's
   * single-bridge behaviour changes. */
  readonly #farm: coreTransport.FarmSupervisor | undefined;
  readonly #farmProxy: coreTransport.BridgeFarmProxy | undefined;
  readonly #rclone: coreRclone.RcloneDaemon;
  readonly #conflicts: coreSync.ConflictStore;
  readonly #engine: coreSync.SyncEngine;
  readonly #scheduler: coreSync.Scheduler;
  /**
   * Rolling-24 h record of what this device has uploaded, so the daily cap can be *planned* against
   * rather than discovered partway through a large folder. Device-local; never synced.
   */
  readonly #uploads: coreSync.UploadLedger;
  readonly #holds: coreSync.QuotaHoldStore;
  readonly #session: ScrambleSession;
  readonly #activity = new ActivityLog();
  readonly #progress: ProgressThrottle;
  readonly #statusEvents: Coalescer;
  readonly #startedAt = Date.now();

  #server: ControlServer | undefined;
  #statusCache: { at: number; status: DaemonStatus } | undefined;
  #statusHeartbeat: NodeJS.Timeout | undefined;
  #remoteFingerprint: string | undefined;
  #rcloneVersion: string | undefined;
  #applyingRemotes: Promise<void> = Promise.resolve();
  #stopping: Promise<void> | undefined;
  #ready = false;
  readonly #onRequestExit: (() => void) | undefined;
  /** Set the instant `requestGracefulShutdown` is accepted — before the drain even starts — so a
   * second concurrent call is rejected immediately rather than racing the first. */
  #shutdownRequested = false;
  /** When the last speed test started — the server-side half of "explicit user action only". */
  #speedTestAt: number | undefined;

  private constructor(parts: {
    config: DaemonConfig;
    logger: Logger;
    env: NodeJS.ProcessEnv;
    token: string | undefined;
    paths: ConfigPaths;
    settings: SettingsStore;
    secrets: SecretStore;
    vaults: VaultManager;
    bridge: coreTransport.BridgeSupervisor;
    farm?: coreTransport.FarmSupervisor;
    farmProxy?: coreTransport.BridgeFarmProxy;
    rclone: coreRclone.RcloneDaemon;
    conflicts: coreSync.ConflictStore;
    session: ScrambleSession;
    onRequestExit?: () => void;
  }) {
    this.#config = parts.config;
    this.#log = parts.logger;
    this.#env = parts.env;
    this.#token = parts.token;
    this.#paths = parts.paths;
    this.#settings = parts.settings;
    this.#secrets = parts.secrets;
    this.#vaults = parts.vaults;
    this.#bridge = parts.bridge;
    this.#farm = parts.farm;
    this.#farmProxy = parts.farmProxy;
    this.#rclone = parts.rclone;
    this.#conflicts = parts.conflicts;
    this.#session = parts.session;
    this.#onRequestExit = parts.onRequestExit;

    this.#uploads = new coreSync.UploadLedger({
      path: coreSync.uploadLedgerPath(parts.paths.root),
      onRepair: (message) => this.#log.warn(message),
      // The account's own figure feeds the PLANNER, not just the display. The buckets only advance
      // when a job finishes, so a daemon killed mid-transfer loses everything that run had already
      // sent — measured 2026-07-27: account 14 GB, ledger 1.99 GB, i.e. the next run would have been
      // sized against 12 GB of allowance that was already gone. Read live rather than cached, so a
      // refresh between two launch decisions is picked up by the second one.
      accountUsedBytes: () => this.#session.account()?.upload?.usedBytes,
    });
    this.#holds = new coreSync.QuotaHoldStore({
      path: coreSync.quotaHoldsPath(parts.paths.root),
      onRepair: (message) => this.#log.warn(message),
    });
    this.#engine = new coreSync.SyncEngine({
      configRoot: parts.paths.root,
      resolveTarget: (vaultId) => this.resolveSyncTarget(vaultId),
      conflicts: parts.conflicts,
      ...(parts.settings.device().rclonePath !== undefined &&
      parts.settings.device().rclonePath !== ''
        ? { rclonePath: parts.settings.device().rclonePath as string }
        : {}),
      bandwidthKiBps: () => this.#settings.device().bandwidthKiBps,
      // The 80 % ceiling, enforced at the spawn point so the scheduler, `syncNow`, the CLI and a
      // remote GUI are all subject to it — a check in any one caller is a check three callers skip.
      // Read per call so changing the setting takes effect without restarting the daemon.
      quota: {
        headroom: (bytes) => this.#uploads.headroom(bytes, this.#ceilingFraction()),
        // Bracketed reserve/release, so two concurrent jobs cannot each be told the whole budget
        // is free. Release is unconditional in `#settle` — a failed job that kept its reservation
        // would shrink the budget permanently until the daemon restarted.
        reserve: (pairId, bytes) => {
          this.#uploads.reserve(pairId, bytes);
        },
        release: (pairId) => {
          this.#uploads.release(pairId);
        },
      },
    });
    this.#scheduler = new coreSync.Scheduler({
      engine: this.#engine,
      plan: () => this.#plan(),
      // A quota wall is a clock, not a fault: the ledger knows the moment the rolling window
      // actually reopens, so a paused pair resumes by itself instead of being parked by backoff
      // hours before the quota moves. See Scheduler's "clock, not a fault" note.
      quotaResumeAt: (now) => this.#uploads.nextResetAt(now),
      // The one place a scheduled run can be capped. Answers `capped` only for a pair the user put
      // into the staged set via `sync.decide`, so automation can never invent a partial upload.
      stagedBudgetFor: (pair) => this.#stagedLaunchFor(pair),
      onError: (err) => this.#log.warn('scheduled sync failed to start', { error: describe(err) }),
    });
    this.#progress = new ProgressThrottle({
      emit: (progress) => this.#emit({ type: 'sync.progress', progress }),
      intervalMs: 250,
    });
    this.#statusEvents = new Coalescer({
      intervalMs: STATUS_EVENT_MS,
      run: async () => {
        const status = await this.status(true);
        this.#emit({ type: 'status', status });
      },
      onError: (err) => this.#log.debug('status broadcast failed', { error: describe(err) }),
    });
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  static async start(options: DaemonStartOptions): Promise<Daemon> {
    const env = options.env ?? process.env;
    const log = options.logger;
    const root = options.config.configDir ?? configRoot(env);
    const paths = await ensureConfigRoot(root);

    const settings = await SettingsStore.open({
      root,
      logger: ({ level, message }) => {
        if (level === 'warn') log.warn(`settings: ${message}`);
        else log.info(`settings: ${message}`);
      },
    });

    const secrets = await openSecretStore(paths, options.config, log);
    // A `VaultManager` built before the keystore is readable would cache every vault as
    // `ciphertext-only`; opening it here (after `unlock`) primes the real states.
    const ref: { daemon: Daemon | undefined } = { daemon: undefined };
    const vaults = await VaultManager.open({
      settings,
      secrets,
      configDir: paths.root,
      destroyRemote: async (vault) => {
        const daemon = ref.daemon;
        if (daemon === undefined) throw new Error('daemon is not running');
        await daemon.destroyVaultRemote(vault);
      },
    });

    const bridgePassword = await ensureBridgePassword(secrets, log);
    log.addSecret(bridgePassword);

    const device = settings.device();

    // Optional bridge isolation (ADR-0011): when `$SCRAMBLESYNC_SCRAMBLE_HOME` is set — the desktop
    // supervisor sets it for every GUI-owned daemon — this daemon runs its Scramble bridge + session
    // against a DEDICATED `<home>/.scramble-cli` state dir with its own login, and on an OS-picked
    // free port instead of the default 1900. That lets it coexist with a user's manual
    // `scramble-cli webdav` mount (which owns 1900 and the real `~/.scramble-cli`) without two
    // bridges ever sharing one state dir. The headless/systemd daemon leaves the env unset and keeps
    // the original shared-home, port-1900 behaviour unchanged.
    const scrambleHome = env['SCRAMBLESYNC_SCRAMBLE_HOME']?.trim();
    const isolated = scrambleHome !== undefined && scrambleHome !== '';
    if (isolated) {
      await mkdir(scrambleHome, { recursive: true, ...(process.platform === 'win32' ? {} : { mode: 0o700 }) });
    }

    const bridgePort =
      parsePort(env['SCRAMBLESYNC_BRIDGE_PORT']) ??
      (isolated ? await freeLoopbackPort() : coreTransport.DEFAULT_BRIDGE_PORT);
    // Resolve how to actually launch scramble-cli on this platform. On POSIX this is just the bare
    // name; on Windows the npm global is a `.cmd` shim that `spawn` cannot run, so the launcher runs
    // its bundled `.js` entry via the current Node/Electron binary instead. Both the bridge and the
    // session must use the same launcher. See scrambleCli.ts.
    const stockCliLauncher = resolveScrambleCliLauncher(device.scrambleCliPath);
    // Optional performance patch (PERFORMANCE.md): a self-verifying, fail-closed rewrite of the same
    // installed bundle's obfuscation decoder + base64 marshalling + upload cipher-input, applied to a
    // sibling `.fast.js` file — never the installed file itself, never committed. Any failure along
    // the way (bundle not found, anchors don't match this build, patched output doesn't parse) falls
    // straight back to `stockCliLauncher` unchanged; the bridge must never be handed something broken.
    const bundlePatch = await coreTransport.resolvePatchedLauncher(stockCliLauncher, { logger: log });
    if (bundlePatch.applied.length > 0) {
      log.info('scramble-cli bundle patched for throughput', { applied: bundlePatch.applied });
    } else if (bundlePatch.notes.length > 0) {
      log.debug('scramble-cli bundle running unpatched', { notes: bundlePatch.notes });
    }
    const cliLauncher = bundlePatch.launcher;
    const bridge = new coreTransport.BridgeSupervisor({
      secrets,
      port: bridgePort,
      binary: cliLauncher.binary,
      prefixArgs: cliLauncher.prefixArgs,
      ...(isolated ? { stateHome: scrambleHome } : {}),
      // ADR-0011: everything the bridge does runs on one saturated core, so a health probe issued
      // mid-transfer queues behind the transfers and times out. Without this the supervisor read
      // that as "unreachable" and would restart a working bridge — observed live on 2026-07-27 at
      // 8.6 MiB/s. `ref.daemon` is undefined only during boot, when nothing is transferring yet.
      isTransferring: (): boolean => {
        const d = ref.daemon;
        return d !== undefined && d.#engine.hasRunningJob();
      },
    });

    // Optional download-only bridge farm (PERFORMANCE.md Tier 2): manual opt-in via
    // SCRAMBLESYNC_DOWNLOAD_FARM_SIZE for now — download-only because it's the half of the farm
    // design proven safe with a COPIED session (no fresh-login provisioning UX to build yet); see
    // FarmSupervisor's own module doc for why uploads are deliberately out of scope here. Uses the
    // same (possibly bundle-patched) launcher as the primary bridge — downloads benefit from the
    // decoder/base64 patches same as the primary does.
    const farmSize = parseFarmSize(env['SCRAMBLESYNC_DOWNLOAD_FARM_SIZE']);
    let farm: coreTransport.FarmSupervisor | undefined;
    let farmProxy: coreTransport.BridgeFarmProxy | undefined;
    if (farmSize !== undefined) {
      const primarySessionHome = isolated ? scrambleHome : homedir();
      const theFarm: coreTransport.FarmSupervisor = new coreTransport.FarmSupervisor({
        secrets,
        size: farmSize,
        primarySessionHome,
        farmRoot: join(paths.root, 'farm'),
        binary: cliLauncher.binary,
        prefixArgs: cliLauncher.prefixArgs,
        logger: log,
        // Same signal the primary bridge gets, and it matters more here: N slots pulling at once
        // is exactly the load that makes a health probe time out on a bridge that is fine.
        isTransferring: (): boolean => {
          const d = ref.daemon;
          return d !== undefined && d.#engine.hasRunningJob();
        },
      });
      farm = theFarm;
      farmProxy = new coreTransport.BridgeFarmProxy({
        backends: () => theFarm.backends(),
        // Every write, and any read the farm can't currently serve, goes to the ONE bridge every
        // rclone remote pointed at before the farm existed — never a farm slot (BridgeFarmProxy's
        // own module doc: this is the actual enforcement point for "download-only", not a comment).
        primaryUrl: () => bridge.url,
        logger: log,
      });
      log.info('download farm enabled', { size: farmSize, primarySessionHome });
    }

    const rcloneDaemon = new coreRclone.RcloneDaemon({
      ...(device.rclonePath !== undefined && device.rclonePath !== ''
        ? { binary: device.rclonePath }
        : {}),
    });

    const conflicts = await coreSync.ConflictStore.open({
      file: paths.conflicts,
      localPathFor: (vaultId, pairId) =>
        vaults.get(vaultId)?.folders.find((pair) => pair.id === pairId)?.localPath,
    });

    // Deliberately the STOCK launcher, not the (possibly bundle-patched) `cliLauncher` above: login/
    // status/logout are one-shot, not throughput-sensitive, and there is no reason to route anything
    // auth-related through a patched bundle when the unpatched vendor code is right there.
    const session = new ScrambleSession({
      logger: log,
      env,
      binary: stockCliLauncher.binary,
      prefixArgs: stockCliLauncher.prefixArgs,
      ...(isolated ? { stateHome: scrambleHome } : {}),
    });

    const daemon = new Daemon({
      config: options.config,
      logger: log,
      env,
      token: options.token,
      paths,
      settings,
      secrets,
      vaults,
      bridge,
      ...(farm !== undefined ? { farm } : {}),
      ...(farmProxy !== undefined ? { farmProxy } : {}),
      rclone: rcloneDaemon,
      conflicts,
      session,
      ...(options.onRequestExit !== undefined ? { onRequestExit: options.onRequestExit } : {}),
    });
    ref.daemon = daemon;
    try {
      await daemon.#boot();
    } catch (err) {
      // Observed live (2026-07-22): a control socket that failed to bind left `scramble-cli
      // webdav` and `rclone rcd` running, because they are started *before* the listener. A
      // failed start must clean up after itself — an orphaned rcd keeps env-injected vault
      // passwords resident in a process nobody owns, which is exactly what `SupervisedProcess`
      // exists to prevent.
      await daemon.stop().catch(() => undefined);
      throw err;
    }
    return daemon;
  }

  async #boot(): Promise<void> {
    this.#wireEvents();

    for (const repair of this.#settings.repairs) {
      this.#activity.add({ level: 'warn', message: `Settings repaired: ${repair}` });
    }

    // Before anything can sync: a daemon that forgets what it uploaded plans as if the quota were
    // free. `load()` never throws — a missing file is a fresh install and a damaged one is repaired.
    await this.#uploads.load();
    await this.#holds.load();
    // Replay the holds into the scheduler. Without this the pair is due on the next tick and pays
    // for a full two-sided listing to reach the identical refusal — and the user is asked a
    // question they already answered, with no sign the daemon remembers.
    for (const hold of this.#holds.all()) {
      if (hold.until !== undefined) this.#scheduler.pauseUntil(hold.pairId, hold.until);
      else if (hold.acknowledgedAt !== undefined) this.#scheduler.markAwaitingDecision(hold.pairId);
      else this.#scheduler.markAwaitingDecision(hold.pairId, hold.recheckAt);
    }

    try {
      await this.#bridge.start();
      void this.#bridge.waitUntilHealthy(BRIDGE_READY_MS).catch((err: unknown) => {
        this.#log.warn('the Scramble bridge did not become healthy', { error: describe(err) });
      });
    } catch (err) {
      this.#log.warn('could not start the Scramble bridge', { error: describe(err) });
      this.#activity.add({ level: 'error', message: `Bridge did not start: ${describe(err)}` });
    }

    if (this.#farmProxy !== undefined) {
      // Just binds a loopback listener — fast, unlike waiting for bridges to become healthy — so this
      // stays in the critical boot path: applyRemotes() below needs #baseUrl() to be truthful.
      try {
        await this.#farmProxy.start();
      } catch (err) {
        this.#log.warn('could not start the download farm proxy; falling back to the single bridge', {
          error: describe(err),
        });
      }
      // Provisioning N bridges (copy session, spawn, wait healthy) can take real time and — before
      // the primary bridge has ever logged in — may not succeed at all yet. Backgrounded so a
      // not-yet-healthy farm never adds latency to daemon startup; individual slot failures already
      // degrade gracefully (FarmSupervisor's own doc) and the proxy just 503s until they recover.
      void this.#farm?.start().catch((err: unknown) => {
        this.#log.warn('download farm did not start', { error: describe(err) });
      });
    }

    try {
      await this.applyRemotes(true);
    } catch (err) {
      this.#log.warn('could not start rclone', { error: describe(err) });
      this.#activity.add({ level: 'error', message: `rclone did not start: ${describe(err)}` });
    }

    await this.#listen();

    if (this.#settings.device().autoSyncEnabled) this.#scheduler.start();
    this.#statusHeartbeat = setInterval(() => this.#statusEvents.request(), STATUS_HEARTBEAT_MS);
    this.#statusHeartbeat.unref?.();
    // Warm the account snapshot now, while becoming ready — otherwise the FIRST status poll after a
    // (re)start finds `account()` empty (it refreshes lazily) and a client can't tell "signed in,
    // account still loading" from "logged out". On an already-logged-in restart there is no `login`
    // event to trigger it, so kick it here. Fire-and-forget: `refreshAccount` never throws, and the
    // client render already distinguishes the loading window.
    void this.#session.refreshAccount().then(() => this.#statusDirty());
    this.#ready = true;
    this.#activity.add({ level: 'info', message: `Daemon ${DAEMON_VERSION} started` });
    this.#log.info('daemon ready', {
      configDir: this.#paths.root,
      socket: this.#server?.path,
      tailscale: this.#config.tailscale,
      autoSync: this.#settings.device().autoSyncEnabled,
    });
  }

  async #listen(): Promise<void> {
    const handler = createControlHandler({ ports: this, logger: this.#log });
    const primary = this.#primaryTarget();
    const additional: ControlSocketTarget[] = [];
    if (this.#config.tailscale) {
      additional.push(await tailscaleControlTarget(this.#config.tailscalePort ?? DEFAULT_TAILSCALE_PORT));
    }
    const server = new ControlServer({
      handler,
      target: primary,
      ...(additional.length > 0 ? { additionalTargets: additional } : {}),
      ...(this.#token !== undefined ? { token: this.#token } : {}),
    });
    await server.listen();
    this.#server = server;
    for (const target of [primary, ...additional]) {
      this.#log.info('control API listening', {
        transport: target.kind,
        where: target.kind === 'unix' ? target.path : `${target.host}:${String(target.port)}`,
      });
    }
  }

  #primaryTarget(): ControlSocketTarget {
    const override = this.#config.socketPath;
    if (override === undefined) return controlSocketPath();
    if (process.platform === 'win32') return { kind: 'unix', path: override };
    // `sun_path` is 108 bytes on Linux and 104 on macOS, and Node reports the overflow as a bare
    // `listen EINVAL` that says nothing about lengths (hit for real while smoke-testing from a
    // deep temp directory). Diagnose it here instead.
    if (Buffer.byteLength(override, 'utf8') > 100) {
      throw new ControlError(
        'bad_request',
        `--socket path is too long (${String(Buffer.byteLength(override, 'utf8'))} bytes): a Unix ` +
          'socket path must stay under ~100 bytes. Put it somewhere shallower, e.g. $XDG_RUNTIME_DIR.',
      );
    }
    return { kind: 'unix', path: override, dir: dirname(override) };
  }

  /**
   * Ordered shutdown. Idempotent, and every step is independently guarded: a failure stopping one
   * child must never skip stopping the next — an orphaned `rclone rcd` holds env-injected vault
   * passwords in a process nobody owns any more.
   */
  async stop(): Promise<void> {
    if (this.#stopping !== undefined) return this.#stopping;
    this.#stopping = (async () => {
      this.#log.info('daemon shutting down');
      this.#ready = false;
      this.#scheduler.stop();
      if (this.#statusHeartbeat !== undefined) clearInterval(this.#statusHeartbeat);
      this.#statusEvents.stop();
      this.#progress.stop();
      await guard(this.#log, 'close the control server', async () => {
        await this.#server?.close();
        this.#server = undefined;
      });
      // Drain any remote-apply still in flight before touching rclone. `applyRemotes` →
      // `restartWithEnv` stops rclone and then spawns a *fresh* `rclone rcd`; a request whose client
      // disconnected keeps its handler running after `server.close()` returns, so without this fence
      // that respawn could land *after* the `stop rclone` step below and orphan an rcd carrying
      // env-injected vault passwords. The control server is already closed, so no new apply can start.
      await this.#applyingRemotes.catch(() => undefined);
      // Jobs first, then the processes they talk to: cancelling after killing rclone would leave
      // the engine waiting on children that are already gone.
      await guard(this.#log, 'stop in-flight sync jobs', () => this.#engine.stop());
      await guard(this.#log, 'stop rclone', () => this.#rclone.stop());
      if (this.#farmProxy !== undefined) {
        await guard(this.#log, 'stop the download farm proxy', () => this.#farmProxy?.stop() ?? Promise.resolve());
      }
      if (this.#farm !== undefined) {
        await guard(this.#log, 'stop the download farm', () => this.#farm?.stop() ?? Promise.resolve());
      }
      await guard(this.#log, 'stop the Scramble bridge', () => this.#bridge.stop());
      this.#session.dispose();
      await guard(this.#log, 'flush settings', () => this.#settings.flush());
      this.#log.info('daemon stopped');
    })();
    return this.#stopping;
  }

  /**
   * Voluntary shutdown, safe to call from a control-API request (see `handler.ts`'s
   * `daemon.shutdown`). Unlike a signal from outside the process, this can afford to let an
   * already-running sync job finish naturally instead of cancelling it — which matters most on
   * Windows, where these children are windowless console processes and `SupervisedProcess`'s own
   * kill-tree path is **always** forceful (see its module doc) — there is no OS-level cooperative
   * stop to fall back on there at all. Draining here, entirely from inside the daemon's own process,
   * is the only way to get a genuinely graceful stop on every platform.
   *
   * Returns immediately; the actual drain, teardown and process exit happen in the background. That
   * ordering is deliberate and safe: the control server is not touched until deep inside `stop()`,
   * which this method's continuation reaches only after the drain — long after the HTTP response for
   * *this* request has been handed to the socket, and `http.Server.close()` itself only stops
   * accepting new connections, it does not cut off a response already in flight.
   */
  requestGracefulShutdown(timeoutMs: number): { accepted: boolean } {
    if (this.#shutdownRequested) return { accepted: false };
    this.#shutdownRequested = true;
    void this.#drainThenRequestExit(timeoutMs);
    return { accepted: true };
  }

  isShuttingDown(): boolean {
    return this.#shutdownRequested;
  }

  async #drainThenRequestExit(timeoutMs: number): Promise<void> {
    this.#log.info('graceful shutdown requested — draining active sync jobs before exit', { timeoutMs });
    this.#scheduler.stop();
    const { drained } = await this.#engine.quiesce(timeoutMs).catch((err: unknown) => {
      this.#log.warn('draining active sync jobs failed; shutting down anyway', { error: describe(err) });
      return { drained: false };
    });
    if (!drained) {
      this.#log.warn('a sync job had not finished by the drain deadline — it was cancelled instead');
    }
    await this.stop();
    this.#onRequestExit?.();
  }

  /**
   * Best-effort **synchronous** SIGKILL of every child the daemon owns (`rclone rcd`, the Scramble
   * bridge). For the process wrapper's `process.exit()` backstops and its `process.on('exit')` hook
   * only — the orderly path is {@link stop}. Safe to call after a clean stop (the children are gone,
   * so it no-ops). Without it, a shutdown timeout or a second Ctrl-C would `process.exit()` while a
   * child is still alive, leaking a process that holds env-injected vault passwords.
   */
  killChildrenNow(): void {
    this.#rclone.process?.killTreeSync();
    this.#bridge.process?.killTreeSync();
    this.#farm?.killAllTreesSync();
  }

  // ── event fan-out ──────────────────────────────────────────────────────────

  #emit(event: ControlEvent): void {
    this.#server?.broadcast(event);
  }

  #statusDirty(): void {
    this.#statusCache = undefined;
    this.#statusEvents.request();
  }

  #wireEvents(): void {
    this.#activity.on((entry) => this.#emit({ type: 'activity', entry }));

    this.#vaults.on((event) => {
      if (event.type === 'vault-state') {
        this.#emit({ type: 'vault.state', vaultId: event.vaultId, state: mapVaultState(event.state) });
      }
      this.#statusDirty();
    });

    this.#engine.on((event) => {
      switch (event.type) {
        case 'job.queued':
        case 'job.started':
          this.#progress.push(mapProgress(event.job.progress));
          this.#statusDirty();
          break;
        case 'progress':
          this.#progress.push(mapProgress(event.progress));
          break;
        case 'conflict.new':
          this.#emit({ type: 'conflict.new', conflict: mapConflict(event.conflict) });
          this.#activity.add({
            level: 'warn',
            vaultId: event.conflict.vaultId,
            pairId: event.conflict.pairId,
            message: `Conflict on ${event.conflict.path} — both versions were kept, choose one`,
          });
          this.#statusDirty();
          break;
        case 'job.finished': {
          const result = event.result;
          this.#recordUploads(result);
          this.#progress.push(mapProgress(result.progress));
          this.#activity.add({
            // A declined or quota-paused run is NOT an error. Logging a deliberate, correct refusal
            // at `error` is what put a red line in the Activity screen for something that worked
            // exactly as designed.
            level: activityLevelFor(result),
            vaultId: result.vaultId,
            pairId: result.pairId,
            message: `${labelForKind(result.kind)}: ${result.message}`,
          });
          // Hold bookkeeping lives here rather than in the scheduler because `job.finished` fires
          // for EVERY trigger — manual, scheduled, CLI, another device. The scheduler only sees the
          // runs it started itself, so a "Sync now" refusal would otherwise record nothing at all,
          // which is exactly the moment someone is standing at the screen waiting to be asked.
          void this.#recordHold(result);
          this.#statusDirty();
          break;
        }
      }
    });

    this.#bridge.on('state', (condition) => {
      this.#emit({ type: 'bridge.status', bridge: mapBridge(this.#bridge.status()) });
      this.#activity.add({
        // `saturated` is a working state, not a warning — see BridgeSupervisor's BridgeProbe docs.
        level:
          condition === 'healthy' ||
          condition === 'saturated' ||
          condition === 'starting' ||
          condition === 'stopped'
            ? 'info'
            : 'warn',
        message:
          condition === 'saturated'
            ? 'Scramble bridge: busy transferring (health probe queued behind transfers)'
            : `Scramble bridge: ${condition}`,
      });
      this.#statusDirty();
    });
    this.#bridge.on('logged-out', ({ detail }) => {
      this.#activity.add({ level: 'error', message: `Not logged in to Scramble Cloud (${detail})` });
      this.#statusDirty();
    });
    this.#bridge.on('log', (entry) => this.#log.debug('bridge', { line: entry.line }));

    this.#rclone.on('ready', () => {
      void this.#refreshRcloneVersion();
      this.#statusDirty();
    });
    this.#rclone.on('exit', (info) => {
      if (!info.expected) {
        this.#activity.add({ level: 'warn', message: 'rclone exited unexpectedly; restarting' });
      }
      this.#statusDirty();
    });
    this.#rclone.on('crash-loop', () => {
      this.#activity.add({ level: 'error', message: 'rclone is crash-looping; restarts disabled' });
      this.#statusDirty();
    });
    this.#rclone.on('log', (entry) => this.#log.debug('rclone', { line: entry.line }));
  }

  // ── rclone remotes ─────────────────────────────────────────────────────────

  /**
   * Rebuild the remote environment for the currently-unlocked vaults and (re)start `rclone rcd`.
   *
   * Serialised, and skipped entirely when the fingerprint has not moved: an rcd restart drains and
   * kills every in-flight rc job, so doing it on an unrelated settings write would be a
   * self-inflicted outage.
   */
  async applyRemotes(force = false): Promise<void> {
    const run = this.#applyingRemotes.then(async () => {
      const built = await this.#buildRemoteEnv();
      // Same source as #baseRemoteInput() — a farm proxy starting/stopping must trip this
      // fingerprint too, or rclone would keep pointing at a now-stale URL.
      const fingerprint = JSON.stringify([this.#baseUrl(), built.baseRemote, Object.keys(built.remoteNames).sort()]);
      if (!force && fingerprint === this.#remoteFingerprint && this.#rclone.isRunning) return;
      this.#remoteFingerprint = fingerprint;
      await this.#rclone.restartWithEnv(built.env);
      void this.#refreshRcloneVersion();
    });
    this.#applyingRemotes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #buildRemoteEnv(): Promise<coreTransport.VaultRemoteEnv> {
    const unlocked = this.#vaults.list().filter((vault) => this.#vaults.state(vault.id) === 'unlocked');
    const vaults: coreTransport.UnlockedVaultRemote[] = [];
    for (const vault of unlocked) {
      try {
        if (vault.encryption === 'scramble') {
          // No layer of ours (ADR-0014) — nothing to fetch from the SecretStore, and asking would
          // throw. Scramble Cloud's own E2E encryption is what protects this vault's contents.
          vaults.push({
            vaultId: vault.id,
            remotePath: vault.scrambleRemotePath,
            encryption: 'scramble',
          });
          continue;
        }
        const material = await this.#vaults.cryptMaterial(vault.id);
        vaults.push({
          vaultId: vault.id,
          remotePath: vault.scrambleRemotePath,
          encryption: 'passphrase',
          crypt: vault.crypt,
          obscuredPassword: material.obscuredPassword,
          obscuredPassword2: material.obscuredPassword2,
        });
      } catch (err) {
        // One unreadable key must not cost every other vault its remote.
        this.#log.warn('skipping a vault while building the rclone environment', {
          vaultId: vault.id,
          error: describe(err),
        });
      }
    }
    return coreTransport.buildVaultRemoteEnv({ base: await this.#baseRemoteInput(), vaults });
  }

  /**
   * The farm proxy, when running, presents the identical WebDAV surface as a single bridge on one
   * URL — every rclone remote (persistent rcd config AND one-shot sync-job env) is built from exactly
   * this value, so this one method is the entire integration seam (`BridgeFarmProxy`'s own module
   * doc). Deliberately tolerant of `#farmProxy.url` throwing (it does before `start()`): `#boot()`
   * always starts it before any caller of this method runs, but if that start itself failed, falling
   * back to `#bridge.url` here — rather than propagating the throw — is what keeps a broken farm
   * proxy from taking down every sync on the device.
   */
  #baseUrl(): string {
    try {
      return this.#farmProxy?.url ?? this.#bridge.url;
    } catch {
      return this.#bridge.url;
    }
  }

  async #baseRemoteInput(): Promise<coreTransport.BaseRemoteInput & { name?: string }> {
    const password = await this.#secrets.get(coreTransport.BRIDGE_SECRET_REF);
    if (password === null || password.length === 0) {
      throw new ControlError('bridge_down', 'no Scramble bridge password is stored on this device');
    }
    return {
      url: this.#baseUrl(),
      user: coreTransport.DEFAULT_BRIDGE_USER,
      obscuredPass: coreTransport.obscure(password),
    };
  }

  /**
   * The environment for one vault's sync job — a complete child environment (rclone is spawned
   * with it verbatim), carrying exactly one vault's crypt key.
   *
   * Throws for a locked or ciphertext-only vault: this is the sync engine's only gate on key
   * state, so it must not be able to succeed for a vault the user has locked.
   */
  async resolveSyncTarget(vaultId: string): Promise<coreSync.SyncTarget> {
    const vault = this.#vaults.require(vaultId);
    let remote: coreTransport.UnlockedVaultRemote;
    if (vault.encryption === 'scramble') {
      remote = { vaultId: vault.id, remotePath: vault.scrambleRemotePath, encryption: 'scramble' };
    } else {
      // Still the sync engine's only gate on key state for a passphrase vault: this throws for a
      // locked or ciphertext-only one, so a job cannot start against a vault the user has locked.
      const material = await this.#vaults.cryptMaterial(vaultId);
      remote = {
        vaultId: vault.id,
        remotePath: vault.scrambleRemotePath,
        encryption: 'passphrase',
        crypt: vault.crypt,
        obscuredPassword: material.obscuredPassword,
        obscuredPassword2: material.obscuredPassword2,
      };
    }
    const built = coreTransport.buildVaultRemoteEnv({
      base: await this.#baseRemoteInput(),
      vaults: [remote],
    });
    const remoteName = built.remoteNames[vaultId];
    if (remoteName === undefined) {
      throw new ControlError('internal', 'could not derive an rclone remote for that vault');
    }
    return { remoteName, env: coreRclone.buildRcloneEnv(built.env, {}, this.#env) };
  }

  /** Destroy a vault's ciphertext in Scramble Cloud. Invoked by `VaultManager.remove`. */
  async destroyVaultRemote(vault: Vault): Promise<void> {
    const client = this.#rclone.client;
    if (client === null) {
      throw new ControlError(
        'rclone_failed',
        'rclone is not running, so the remote copy cannot be deleted — refusing to drop the local key',
      );
    }
    const base = coreTransport.DEFAULT_BASE_REMOTE_NAME;
    this.#log.warn('purging a vault from Scramble Cloud', {
      vaultId: vault.id,
      remotePath: vault.scrambleRemotePath,
    });
    await client.call('operations/purge', { fs: `${base}:`, remote: vault.scrambleRemotePath });
  }

  async #refreshRcloneVersion(): Promise<void> {
    const client = this.#rclone.client;
    if (client === null) return;
    try {
      const version = await client.version();
      this.#rcloneVersion = version.version;
    } catch (err) {
      this.#log.debug('could not read the rclone version', { error: describe(err) });
    }
  }

  #plan(): coreSync.SchedulerPlan {
    const device = this.#settings.device();
    const defaults = this.#settings.global().defaults;
    return {
      autoSyncEnabled: device.autoSyncEnabled,
      vaults: this.#vaults.list().map((vault) => {
        const interval = vault.schedule.intervalSeconds ?? defaults.syncIntervalSeconds;
        return {
          vaultId: vault.id,
          ...(interval > 0 ? { intervalSeconds: interval } : {}),
          pairs: vault.folders,
          unlocked: this.#vaults.state(vault.id) === 'unlocked',
        };
      }),
    };
  }

  // ── DaemonPorts: status & session ──────────────────────────────────────────

  async status(force = false): Promise<DaemonStatus> {
    const cached = this.#statusCache;
    if (!force && cached !== undefined && Date.now() - cached.at < STATUS_CACHE_MS) {
      return cached.status;
    }

    const session = await this.#session.status();
    const bridgeStatus = this.#bridge.status();
    const issues: string[] = [];

    const vaults: VaultStatus[] = [];
    for (const vault of this.#vaults.list()) {
      const folders: FolderPairStatus[] = [];
      for (const pair of vault.folders) {
        folders.push(await this.#pairStatus(vault, pair));
      }
      const lastSync = folders
        .map((folder) => folder.lastSync)
        .filter((value): value is NonNullable<FolderPairStatus['lastSync']> => value !== undefined)
        .sort((a, b) => (a.at < b.at ? 1 : -1))[0];
      vaults.push({
        id: vault.id,
        name: vault.name,
        state: mapVaultState(this.#vaults.state(vault.id)),
        encryption: vault.encryption,
        scrambleRemotePath: vault.scrambleRemotePath,
        folders,
        ...(lastSync !== undefined ? { lastSync } : {}),
        totalConflicts: folders.reduce((sum, folder) => sum + folder.conflictCount, 0),
      });
    }

    if (!session.loggedIn) issues.push('Not logged in to Scramble Cloud — run `lowscramble login`.');
    if (!bridgeStatus.healthy) {
      issues.push(
        `Scramble bridge is ${bridgeStatus.condition}${
          bridgeStatus.lastError !== undefined ? `: ${bridgeStatus.lastError}` : ''
        }`,
      );
    }
    if (!this.#rclone.isRunning) issues.push('rclone is not running — syncs cannot start.');
    if (!this.#secrets.isUnlocked()) issues.push('The keystore is locked — no vault can be unlocked.');

    const health = this.#health(session.loggedIn, bridgeStatus.condition, issues);
    const account = this.#session.account();
    const status: DaemonStatus = {
      version: DAEMON_VERSION,
      health,
      host: hostname(),
      platform: process.platform,
      loggedIn: session.loggedIn,
      ...(account !== undefined ? { account } : {}),
      upload: this.#uploadStatus(),
      bridge: mapBridge(bridgeStatus),
      rclone: {
        running: this.#rclone.isRunning,
        ...(this.#rcloneVersion !== undefined ? { version: this.#rcloneVersion } : {}),
        ...(this.#rclone.url !== null ? { rcUrl: this.#rclone.url } : {}),
      },
      vaults,
      issues,
    };
    this.#statusCache = { at: Date.now(), status };
    return status;
  }

  /**
   * The daily UPLOAD allowance — deliberately separate from `account`, which is total storage.
   *
   * Both are synchronous and side-effect-free, and `status()` is cached for a second, so this is
   * cheap enough to compute on every call rather than tracked separately and risk disagreeing.
   */
  #uploadStatus(): UploadQuotaStatus {
    const fraction = this.#ceilingFraction();
    const budget = this.#uploads.budget(fraction);
    const server = this.#session.account()?.upload;
    // Deliberately NOT `budget.usedBytes`: since the ledger folds the account figure in via `max`,
    // that field is now the *charged* total, and reporting it as this machine's share would
    // attribute every other device's traffic to this one. `usedLast24h()` is the buckets alone.
    const thisDeviceBytes = this.#uploads.usedLast24h();

    // The server's own count wins whenever we have it. The ledger stops being the answer and
    // becomes two narrower things: what THIS device contributed (the only attribution the server
    // cannot give), and the fallback while `info` is stale or unreachable.
    const serverUsed = server === undefined ? undefined : server.usedBytes;
    if (server === undefined || serverUsed === undefined) {
      return {
        ...budget,
        source: 'device-estimate',
        thisDeviceBytes,
        nextResetAt: this.#uploads.nextResetAt(),
      };
    }

    const capBytes = server.capBytes ?? budget.capBytes;
    const budgetBytes = Math.floor(capBytes * fraction);
    // `budget.usedBytes` — the max of the two — not `serverUsed` alone. They differ exactly when
    // the ledger knows about bytes the server has not counted yet, and showing the smaller number
    // would advertise headroom the planner (correctly) refuses to spend.
    const used = Math.max(serverUsed, budget.usedBytes);
    return {
      capBytes,
      ceilingFraction: fraction,
      budgetBytes,
      usedBytes: used,
      reservedBytes: budget.reservedBytes,
      remainingBytes: Math.max(0, budgetBytes - used - budget.reservedBytes),
      source: 'account',
      thisDeviceBytes,
      nextResetAt: server.resetAt ?? this.#uploads.nextResetAt(),
    };
  }

  async #pairStatus(vault: Vault, pair: FolderPair): Promise<FolderPairStatus> {
    const vaultId = vault.id;
    const job = this.#engine.jobFor(pair.id);
    const last = this.#engine.lastResult(pair.id);
    let needsResync = false;
    try {
      needsResync = await this.#engine.needsResync(vaultId, pair);
    } catch {
      /* the state dir is unreadable; report "no baseline" rather than failing the whole status */
      needsResync = pair.mode === 'sync';
    }
    const nextRunAt = this.#scheduler.dueAt(pair.id);
    return {
      pairId: pair.id,
      localPath: pair.localPath,
      remoteSubpath: pair.remoteSubpath,
      mode: pair.mode,
      enabled: pair.enabled,
      ...(pair.uploadPriority !== undefined ? { uploadPriority: pair.uploadPriority } : {}),
      ...(this.#holds.isStaged(pair.id) ? { staged: true } : {}),
      ...(job !== undefined ? { progress: mapProgress(job.progress) } : {}),
      ...(last !== undefined
        ? { lastSync: { at: last.finishedAt, ok: last.ok, summary: last.message } }
        : {}),
      conflictCount: this.#conflicts.count(vaultId, pair.id),
      needsResync,
      ...(() => {
        const hold = this.#holdFor(vault, pair, needsResync);
        return hold !== undefined ? { hold } : {};
      })(),
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
    };
  }

  /**
   * Why this pair will not make progress unaided — or `undefined`, the normal case.
   *
   * **The precedence is load-bearing.** A pair can carry a stale `parked` flag from an older,
   * unrelated failure while now being held on a decision; rendering "stopped retrying" over
   * "waiting on you" sends the user to entirely the wrong remedy. The stored hold is the most
   * specific fact, so it wins.
   */
  #holdFor(vault: Vault, pair: FolderPair, needsResync: boolean): PairHold | undefined {
    const held = this.#holds.get(pair.id);
    if (held !== undefined) {
      if (held.until !== undefined) {
        return {
          kind: 'waiting-for-quota',
          until: held.until,
          cause: held.cause ?? 'cap-reached',
          ...(held.plan !== undefined ? { plan: mapPlan(held.plan) } : {}),
          ...(this.#holds.isStaged(pair.id) ? { staged: true } : {}),
        };
      }
      return {
        kind: 'needs-decision',
        since: held.since,
        message: held.message,
        ...(held.plan !== undefined ? { plan: mapPlan(held.plan) } : {}),
        choices: this.#choicesFor(vault, pair, held),
        ...(held.acknowledgedAt !== undefined ? { acknowledgedAt: held.acknowledgedAt } : {}),
        ...(held.recheckAt !== undefined ? { recheckAt: held.recheckAt } : {}),
        ...(this.#holds.isStaged(pair.id) ? { staged: true } : {}),
      };
    }
    const pausedUntil = this.#scheduler.quotaPausedUntil(pair.id);
    if (pausedUntil !== undefined) {
      return { kind: 'waiting-for-quota', until: pausedUntil, cause: 'cap-reached' };
    }
    if (this.#scheduler.isParked(pair.id)) return { kind: 'parked', needsResync };
    return undefined;
  }

  /**
   * Fold a finished job's transferred bytes into the rolling upload ledger.
   *
   * **Every byte a job moved is counted as an upload, in both modes.** For `backup` that is exactly
   * right — it is one-way local→remote. For `sync` (bisync) it over-counts, because a download is
   * charged as if it were an upload. That is deliberate: the alternative is splitting the direction
   * out of rclone's per-object log lines, and until that is built and *verified*, the choice is
   * between over-counting (we ask the user about a large sync we could have run) and under-counting
   * (we start a sync that cannot finish and burn the day's quota discovering it). The whole point
   * of the ledger is to be a conservative lower bound on headroom, so it rounds this way.
   *
   * Counted even when the job failed: bytes that reached the cloud before a 403 still spent quota.
   */
  /**
   * Turn a finished job into (or out of) a persisted hold.
   *
   * Persisted rather than kept in memory because rediscovering a refusal costs a full two-sided
   * `--dry-run` listing over the single-core bridge (ADR-0011) — minutes on a large folder, to
   * re-derive an answer we already had and to ask the user a question they already answered.
   */
  async #recordHold(result: coreSync.SyncJobResult): Promise<void> {
    try {
      if (result.ok) {
        if (result.budgetReached === true) {
          // A staged slice that stopped at its cutoff. `ok` is true and the phase is `done`, so
          // without this the pair would read as finished and `clear()` would tear down the staging
          // with most of the folder still on disk. It is a wait, not a completion: record when the
          // allowance reopens, and carry the *fresh* measurement so the row's remaining-days figure
          // counts down instead of repeating the number from the day staging was agreed.
          const until = this.#uploads.nextResetAt();
          await this.#holds.setWaiting(
            result.pairId,
            result.vaultId,
            result.kind,
            until,
            'budget-spent',
            result.plan,
          );
          this.#scheduler.pauseUntil(result.pairId, until);
          return;
        }
        // Genuinely finished — `clear()`, which drops the staging too. The folder fits now.
        await this.#holds.clear(result.pairId);
        return;
      }
      if (result.failure === 'quota-plan-required') {
        const recheckAt = this.#uploads.nextResetAt();
        this.#scheduler.markAwaitingDecision(result.pairId, recheckAt);
        await this.#holds.set({
          vaultId: result.vaultId,
          pairId: result.pairId,
          // The kind that was REFUSED, not the pair's current mode — flipping the mode while a hold
          // is open must not smuggle a bisync into the staged path.
          kind: result.kind,
          since: result.finishedAt,
          message: result.message,
          ...(result.plan !== undefined ? { plan: result.plan } : {}),
          recheckAt,
        });
        return;
      }
      if (result.failure === 'quota-exceeded') {
        const until = this.#uploads.nextResetAt();
        await this.#holds.setWaiting(result.pairId, result.vaultId, result.kind, until, 'cap-reached');
      }
    } catch (err) {
      // Bookkeeping must never take down a job's completion path.
      this.#log.warn('could not persist the quota hold', { error: describe(err) });
    }
  }

  #recordUploads(result: coreSync.SyncJobResult): void {
    const bytes = result.progress.transferredBytes;
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.#uploads.record(bytes);
    void this.#uploads
      .flush()
      .catch((err: unknown) =>
        this.#log.warn('could not persist the upload ledger', { error: describe(err) }),
      );
  }

  #health(loggedIn: boolean, condition: coreTransport.BridgeCondition, issues: string[]): DaemonHealth {
    if (!this.#ready) return 'starting';
    if (!loggedIn || condition === 'logged-out') return 'logged-out';
    if (issues.length > 0) return 'degraded';
    return 'ready';
  }

  async login(email: string, password: string): Promise<{ needsVerification: boolean }> {
    const result = await this.#session.login(email, password);
    if (!result.needsVerification) await this.#afterLogin();
    return result;
  }

  async loginVerify(code: string): Promise<void> {
    await this.#session.verify(code);
    await this.#afterLogin();
  }

  async #afterLogin(): Promise<void> {
    this.#activity.add({ level: 'info', message: 'Logged in to Scramble Cloud' });
    // The bridge refuses to start at all without a session (verified), so a login is exactly when
    // it becomes startable — and when a previously logged-out bridge must be replaced.
    try {
      await this.#bridge.restart();
      await this.#bridge.waitUntilHealthy(BRIDGE_READY_MS);
      await this.applyRemotes(true);
    } catch (err) {
      this.#log.warn('bridge did not come up after login', { error: describe(err) });
    }
    this.#statusDirty();
  }

  async logout(): Promise<void> {
    await this.#session.logout();
    await guard(this.#log, 'stop the bridge after logout', () => this.#bridge.stop());
    this.#activity.add({ level: 'info', message: 'Logged out of Scramble Cloud' });
    this.#statusDirty();
  }

  // ── DaemonPorts: vaults ────────────────────────────────────────────────────

  listVaults(): Vault[] {
    return this.#vaults.list();
  }

  async createVault(input: VaultCreateInput): Promise<Vault> {
    const vault = await this.#vaults.create({
      name: input.name,
      ...(input.scrambleRemotePath !== undefined ? { scrambleRemotePath: input.scrambleRemotePath } : {}),
      defaultMode: input.defaultMode,
      ...(input.encryption !== undefined ? { encryption: input.encryption } : {}),
      ...(input.crypt !== undefined ? { crypt: input.crypt } : {}),
      ...(input.passphrase !== undefined ? { passphrase: input.passphrase } : {}),
    });
    this.#activity.add({ level: 'info', vaultId: vault.id, message: `Vault "${vault.name}" created` });
    await this.applyRemotes();
    return vault;
  }

  async updateVault(vaultId: string, patch: VaultPatch): Promise<Vault> {
    const vault = await this.#vaults.update(vaultId, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.defaultMode !== undefined ? { defaultMode: patch.defaultMode } : {}),
      ...(patch.scheduleIntervalSeconds !== undefined
        ? { scheduleIntervalSeconds: patch.scheduleIntervalSeconds }
        : {}),
    });
    this.#statusDirty();
    return vault;
  }

  async deleteVault(vaultId: string, deleteRemote: boolean): Promise<void> {
    const vault = this.#vaults.require(vaultId);
    this.#engine.cancelVault(vaultId);
    for (const pair of vault.folders) this.#progress.forget(pair.id);
    await this.#vaults.remove(vaultId, { deleteRemote });
    await this.#conflicts.clearPair(vaultId);
    await rm(vaultStateDir(vaultId, this.#paths.root), { recursive: true, force: true }).catch(
      (err: unknown) => this.#log.warn('could not remove the vault state dir', { error: describe(err) }),
    );
    this.#activity.add({
      level: 'info',
      message: `Vault "${vault.name}" removed${deleteRemote ? ' (remote data deleted)' : ''}`,
    });
    await this.applyRemotes();
  }

  async unlockVault(vaultId: string, passphrase: string): Promise<VaultUiState> {
    const state = await this.#vaults.unlock(vaultId, passphrase);
    await this.applyRemotes();
    return mapVaultState(state);
  }

  async lockVault(vaultId: string): Promise<VaultUiState> {
    // Cancel first: a job whose vault is locked mid-run would keep using a key the user has just
    // asked the daemon to forget.
    this.#engine.cancelVault(vaultId);
    const state = await this.#vaults.lock(vaultId);
    await this.applyRemotes();
    return mapVaultState(state);
  }

  // ── DaemonPorts: folder pairs ──────────────────────────────────────────────

  async addFolder(input: FolderAddInput): Promise<FolderPair> {
    const pair = await this.#vaults.addFolder({
      vaultId: input.vaultId,
      localPath: input.localPath,
      ...(input.remoteSubpath !== undefined ? { remoteSubpath: input.remoteSubpath } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.excludes !== undefined ? { excludes: input.excludes } : {}),
      ...(input.uploadPriority !== undefined ? { uploadPriority: input.uploadPriority } : {}),
    });
    this.#activity.add({
      level: 'info',
      vaultId: input.vaultId,
      pairId: pair.id,
      message: `Folder added: ${pair.localPath} (${pair.mode})`,
    });
    this.#statusDirty();
    return pair;
  }

  async updateFolder(vaultId: string, pairId: string, patch: FolderPatch): Promise<FolderPair> {
    const before = this.#vaults.require(vaultId).folders.find((p) => p.id === pairId);
    const pair = await this.#vaults.updateFolder(vaultId, pairId, {
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.excludes !== undefined ? { excludes: patch.excludes } : {}),
      ...(patch.remoteSubpath !== undefined ? { remoteSubpath: patch.remoteSubpath } : {}),
      ...(patch.uploadPriority !== undefined ? { uploadPriority: patch.uploadPriority } : {}),
    });
    // Moving where a two-way pair lands in the vault (`remoteSubpath`), or switching its sync
    // direction (`mode`), invalidates the bisync baseline: it describes a different Path2. Reusing
    // it makes every subsequent run abort as "retryable without --resync" forever while the GUI/CLI
    // keep saying "just retry", so the folder silently stops syncing. Drop the baseline — exactly as
    // `removeFolder` does — so the engine's resync gate forces an explicit user resync.
    if (baselineInvalidatedBy(before, pair)) {
      this.#engine.cancel(pairId);
      this.#scheduler.reset(pairId);
      await this.#engine.dropBaseline(vaultId, pairId).catch((err: unknown) =>
        this.#log.warn('could not drop the bisync baseline after a folder change', {
          vaultId,
          pairId,
          error: describe(err),
        }),
      );
    }
    // Any edit that changes *what would transfer* invalidates a standing quota hold, because the
    // hold quotes byte counts that are now wrong. Excludes matter most: "exclude part of it" is the
    // primary remedy the dialog itself recommends, and without this the pair stays held forever
    // with a plan describing files the user just removed from it.
    if (baselineInvalidatedBy(before, pair) || !sameExcludes(before?.excludes, pair.excludes)) {
      this.#scheduler.reset(pairId);
      // `clearHold`, not `clear`: the stale *question* goes, the user's standing answer stays. They
      // said "send it over several days" and then trimmed the folder — that makes the arrangement
      // shorter, not cancelled. If the trim was enough, the next slice finishes it and `#recordHold`
      // tears the staging down on its own.
      await this.#holds.clearHold(pairId);
    }
    this.#statusDirty();
    return pair;
  }

  async removeFolder(vaultId: string, pairId: string): Promise<void> {
    this.#engine.cancel(pairId);
    await this.#vaults.removeFolder(vaultId, pairId);
    await this.#conflicts.clearPair(vaultId, pairId);
    this.#progress.forget(pairId);
    this.#scheduler.reset(pairId);
    // A hold belongs to a pair; without this, re-adding the same folder later inherits a stranger's
    // refusal and its stale byte counts.
    await this.#holds.clear(pairId);
    // The bisync baseline goes with the pair: keeping it would silently re-use a stale listing if
    // the same local folder is added again later.
    await rm(pairStateDir(vaultId, pairId, this.#paths.root), { recursive: true, force: true }).catch(
      (err: unknown) => this.#log.warn('could not remove the pair state dir', { error: describe(err) }),
    );
    this.#activity.add({ level: 'info', vaultId, pairId, message: 'Folder removed' });
    this.#statusDirty();
  }

  // ── DaemonPorts: sync ──────────────────────────────────────────────────────

  async syncNow(vaultId: string, pairId?: string): Promise<string[]> {
    const vault = this.#vaults.require(vaultId);
    this.#assertSyncable(vaultId);
    const pairs = this.#pairsFor(vault.folders, pairId).filter((pair) => pair.enabled);
    const jobIds: string[] = [];
    for (const pair of pairs) {
      this.#scheduler.reset(pair.id);
      // Pressing "Sync now" is the user asking again, so drop any standing hold and let the gate
      // re-measure. If it still does not fit, `job.finished` writes a fresh hold with current
      // numbers — which is exactly what makes the dialog show today's figures, not last week's.
      //
      // `clearHold` keeps a standing daily arrangement: "Sync now" is a nudge, not a cancellation,
      // and the run below is sized by `#stagedLaunchFor` so the nudge still respects the day's cap.
      await this.#holds.clearHold(pair.id);
      const launch = this.#stagedLaunchFor(pair);
      if (launch.kind === 'skip') {
        // Staged, and today's allowance is already spent. Say so rather than starting a run that
        // would be refused — and record it durably, because a human is at the screen right now.
        const until = launch.until ?? this.#uploads.nextResetAt();
        this.#scheduler.pauseUntil(pair.id, until);
        await this.#holds.setWaiting(pair.id, vaultId, 'backup', until, 'budget-spent');
        this.#statusDirty();
        continue;
      }
      const promise = this.#engine.run({
        vaultId,
        pair,
        trigger: 'manual',
        ...(launch.kind === 'capped' ? { budgetBytes: launch.budgetBytes } : {}),
      });
      const job = this.#engine.jobFor(pair.id);
      if (job === undefined) {
        // The engine refused before queueing anything — surface why (it rejects immediately).
        await promise;
        continue;
      }
      promise.catch((err: unknown) => this.#log.warn('sync job failed', { error: describe(err) }));
      jobIds.push(job.jobId);
    }
    return jobIds;
  }

  async cancelSync(vaultId: string, pairId?: string): Promise<string[]> {
    this.#vaults.require(vaultId);
    if (pairId === undefined) return this.#engine.cancelVault(vaultId);
    this.#pairsFor(this.#vaults.require(vaultId).folders, pairId);
    return this.#engine.cancel(pairId);
  }

  async resync(vaultId: string, pairId: string): Promise<string> {
    const vault = this.#vaults.require(vaultId);
    this.#assertSyncable(vaultId);
    const pair = this.#pairsFor(vault.folders, pairId)[0];
    if (pair === undefined) throw new ControlError('not_found', 'no such folder pair in that vault');
    this.#scheduler.reset(pairId);
    // An explicit resync is the user overriding whatever we were holding for; the gate will
    // re-measure and re-hold if it still does not fit.
    await this.#holds.clear(pairId);
    const promise = this.#engine.resync({ vaultId, pair, trigger: 'manual' });
    const job = this.#engine.jobFor(pairId);
    if (job === undefined) {
      await promise;
      throw new ControlError('internal', 'the resync did not start');
    }
    promise.catch((err: unknown) => this.#log.warn('resync failed', { error: describe(err) }));
    this.#activity.add({ level: 'warn', vaultId, pairId, message: 'Resync requested (baseline rebuild)' });
    return job.jobId;
  }

  /**
   * Which answers this pair may actually be offered for this hold.
   *
   * **This one method is the whole "the daemon enforces, the GUI presents" rule.** `decideQuotaPlan`
   * re-runs it before acting, so the list a client renders and the list the daemon honours are the
   * same computation — a CLI that hard-codes `--choice daily` against a two-way pair is refused
   * rather than obeyed, and the two can never drift apart as the code changes.
   *
   * Never returns an empty array: there is always something to say, even if it is only "not now".
   */
  #choicesFor(vault: Vault, pair: FolderPair, held: coreSync.StoredHold): QuotaChoice[] {
    const choices: QuotaChoice[] = [];

    // `wait` is only honest when something will actually pick the pair up again. The scheduler
    // DELETES the state of a manual-only or disabled pair on every pass, so a timed pause on one is
    // silently discarded — offering "start it at 04:20" there would promise something nothing does.
    const interval = vault.schedule?.intervalSeconds ?? this.#settings.global().defaults.syncIntervalSeconds;
    const unattended = pair.enabled && this.#settings.device().autoSyncEnabled && interval > 0;
    if (held.plan?.retryAt !== undefined && unattended) {
      choices.push('wait');
    }

    // Staging. Gated on BOTH the refused kind and the pair's current mode: `--max-transfer` on a
    // bisync was verified to destroy the baseline and demand a resync, so a pair flipped to two-way
    // while a backup hold was open must lose the option rather than carry it across.
    if (held.kind === 'backup' && pair.mode === 'backup' && pair.enabled) {
      // Both arms need something worth sending today; below the floor a capped run pays for a full
      // listing over the single-core bridge to move almost nothing. See `MIN_STAGED_RUN_BYTES`.
      if (this.#todaysSlice().kind === 'capped') choices.push('today-only');
      // `daily` additionally needs something to start tomorrow's slice unattended — otherwise the
      // standing arrangement is one the app has no way of keeping.
      if (unattended) choices.push('daily');
    }

    choices.push('dismiss');
    return choices;
  }

  /**
   * Whether this pair's next run is whole, capped at today's remaining allowance, or skipped.
   *
   * The daemon side of `Scheduler`'s `stagedBudgetFor` port, and also what `sync.decide` uses to
   * size the run it starts immediately — one function, so what is offered, what is scheduled and
   * what is actually spawned cannot disagree.
   */
  #stagedLaunchFor(pair: FolderPair): coreSync.StagedLaunch {
    if (!this.#holds.isStaged(pair.id)) return { kind: 'uncapped' };
    if (pair.mode !== 'backup') {
      // Only reachable if the pair was flipped to two-way while staged. Tear the arrangement down
      // rather than carrying it: a capped bisync is the one thing `--max-transfer` must never see.
      this.#holds.clearStaged(pair.id);
      return { kind: 'uncapped' };
    }
    const launch = this.#todaysSlice(pair.id);
    if (launch.kind === 'skip') {
      // Persisted, not merely paused in memory. `Scheduler.pauseUntil` alone left `QuotaHoldStore`
      // holding *yesterday's* record, and `#holdFor` prefers the stored hold over the scheduler's
      // pause — so the row went on saying "continues at 04:00" about a 04:00 that had already been
      // and gone, for as many days as the allowance stayed below the floor.
      const vaultId = this.#vaultIdOf(pair.id);
      // Skipped rather than written with a placeholder: `readHold` rejects an empty `vaultId`, so a
      // placeholder would be silently discarded on the next load — a record that looks written and
      // is not is worse than no record.
      if (vaultId !== undefined) {
        void this.#holds
          .setWaiting(pair.id, vaultId, 'backup', launch.until, 'budget-spent')
          .catch((err: unknown) =>
            this.#log.warn('could not persist the staged wait', { error: describe(err) }),
          );
      }
    }
    return launch;
  }

  /** The vault a pair belongs to, for the bookkeeping paths that only have a pair id. */
  #vaultIdOf(pairId: string): string | undefined {
    for (const vault of this.#vaults.list()) {
      if (vault.folders.some((p) => p.id === pairId)) return vault.id;
    }
    return undefined;
  }

  /**
   * How big a capped run may be right now — independent of whether any pair is staged.
   *
   * Split out from {@link #stagedLaunchFor} because two callers ask the *budget* question about a
   * pair that is **not** staged: `#choicesFor`, deciding whether "just today's worth" is worth
   * offering, and the `today-only` arm, which is a one-off. Folding them together answered
   * `uncapped` for every unstaged pair and quietly withheld the button it was meant to authorise.
   *
   * @param reserveFor when the answer is about to become a real run's `--max-transfer`, the pair id
   * to claim the bytes for. **Omitting it is only correct for a read-only question.**
   *
   * Without the claim, two staged folders decided in the same tick were each handed the *whole*
   * remaining allowance as their own cap and together spent twice it — the exact defect
   * `UploadLedger`'s reservations exist to prevent, reintroduced on the capped path because the cap
   * is baked into argv at launch time while `#checkQuota`'s own `reserve()` only fires later, during
   * the pre-flight. By then it is far too late to shrink a cap that has already been committed.
   */
  #todaysSlice(
    reserveFor?: string,
  ): { kind: 'capped'; budgetBytes: number } | { kind: 'skip'; until: number } {
    const budget = this.#uploads.budget(this.#ceilingFraction());
    if (budget.remainingBytes < MIN_STAGED_RUN_BYTES) {
      // Never expressed as a tiny `--max-transfer`: `buildBackupArgs` throws on a non-positive
      // budget, that settles as `precondition`, and `precondition` is an ordinary failure — so a
      // staged pair would back off and park itself after eight days of doing exactly as asked.
      if (reserveFor !== undefined) this.#uploads.release(reserveFor);
      return { kind: 'skip', until: this.#uploads.nextResetAt() };
    }
    if (reserveFor !== undefined) {
      // Keyed by pair id, so re-deciding the same pair replaces rather than doubles. `#checkQuota`
      // later replaces this with the *measured* figure, which can only be smaller. A reservation
      // that leaks (the engine throws before enqueueing, so nothing settles) errs towards believing
      // there is LESS headroom than there is — the conservative direction — and is in-memory only.
      this.#uploads.reserve(reserveFor, budget.remainingBytes);
    }
    return { kind: 'capped', budgetBytes: budget.remainingBytes };
  }

  /**
   * Start one staged slice now, or record why it cannot start yet.
   *
   * Shared by the `today-only` and `daily` arms of {@link decideQuotaPlan} so a user who says yes at
   * 23:55, with the allowance already spent, gets "it starts at 04:00" rather than a job that fails.
   */
  async #startStagedSlice(
    vaultId: string,
    pair: FolderPair,
    kind: coreSync.SyncJobKind,
  ): Promise<{ accepted: true; jobId?: string; resumesAt?: number }> {
    // Claims the bytes before returning, so a second decision landing a moment later is sized
    // against what is really left rather than against what was left before this one.
    const launch = this.#todaysSlice(pair.id);
    if (launch.kind === 'skip') {
      this.#scheduler.pauseUntil(pair.id, launch.until);
      await this.#holds.setWaiting(pair.id, vaultId, kind, launch.until, 'budget-spent');
      this.#statusDirty();
      return { accepted: true, resumesAt: launch.until };
    }

    const promise = this.#engine.run({
      vaultId,
      pair,
      trigger: 'manual',
      budgetBytes: launch.budgetBytes,
    });
    const job = this.#engine.jobFor(pair.id);
    if (job === undefined) {
      // The engine refused before queueing — surface the real reason instead of a bare "internal".
      const result = await promise;
      throw new ControlError('internal', result.message);
    }
    promise.catch((err: unknown) =>
      this.#log.warn('staged sync failed', { error: describe(err) }),
    );
    this.#statusDirty();
    return { accepted: true, jobId: job.jobId };
  }

  async decideQuotaPlan(
    vaultId: string,
    pairId: string,
    choice: QuotaChoice,
  ): Promise<{ accepted: true; jobId?: string; resumesAt?: number }> {
    const vault = this.#vaults.require(vaultId);
    const pair = this.#pairsFor(vault.folders, pairId)[0];
    if (pair === undefined) throw new ControlError('not_found', 'no such folder pair in that vault');

    const held = this.#holds.get(pairId);
    if (held === undefined || held.until !== undefined) {
      throw new ControlError(
        'not_found',
        'this folder is not waiting on an upload-allowance decision',
      );
    }
    if (!this.#choicesFor(vault, pair, held).includes(choice)) {
      throw new ControlError('unsupported', `"${choice}" is not available for this folder`);
    }

    switch (choice) {
      case 'wait': {
        const until = held.plan?.retryAt ?? this.#uploads.nextResetAt();
        this.#scheduler.pauseUntil(pairId, until);
        await this.#holds.setWaiting(pairId, vaultId, held.kind, until, 'you-chose-to-wait');
        this.#activity.add({
          level: 'info',
          vaultId,
          pairId,
          message: 'Waiting for the upload allowance — this folder starts on its own',
        });
        this.#statusDirty();
        return { accepted: true, resumesAt: until };
      }
      case 'today-only': {
        // The question is answered, so the hold goes — but `clearHold`, not `clear`: a pair that is
        // already under a standing `daily` arrangement and gets a one-off nudge must not have that
        // arrangement silently revoked.
        await this.#holds.clearHold(pairId);
        this.#scheduler.reset(pairId);
        this.#activity.add({
          level: 'info',
          vaultId,
          pairId,
          message: "Sending as much as today's upload allowance permits",
        });
        return this.#startStagedSlice(vaultId, pair, held.kind);
      }
      case 'daily': {
        // Order matters: `clearHold` first, `setStaged` second. Reversed — or written with `clear`,
        // which drops the staged set too — the standing decision is wiped by the very call that
        // records it, and the pair sends one slice and then asks the same question tomorrow.
        await this.#holds.clearHold(pairId);
        await this.#holds.setStaged(pairId);
        this.#scheduler.reset(pairId);
        this.#activity.add({
          level: 'info',
          vaultId,
          pairId,
          message: 'Sending a slice of this folder every day until it is fully uploaded',
        });
        return this.#startStagedSlice(vaultId, pair, held.kind);
      }
      case 'dismiss': {
        // Deliberately does NOT set `enabled: false`. `enabled` means "I paused this folder" and
        // belongs to the user; a hold is ours. The app must not rewrite the user's own settings to
        // represent an internal state it invented.
        await this.#holds.acknowledge(pairId);
        this.#scheduler.markAwaitingDecision(pairId);
        this.#statusDirty();
        return { accepted: true };
      }
    }
  }

  /** Stop a standing daily arrangement without touching the folder's own settings. */
  async stopStaging(vaultId: string, pairId: string): Promise<void> {
    const vault = this.#vaults.require(vaultId);
    const pair = this.#pairsFor(vault.folders, pairId)[0];
    if (pair === undefined) throw new ControlError('not_found', 'no such folder pair in that vault');
    if (!this.#holds.isStaged(pairId)) return;
    // Awaited, unlike the self-healing `clearStaged` call in `#stagedLaunchFor`: this one answers a
    // human who is being told "ok, stopped". A lost background flush there costs one extra capped
    // run; here it would silently resurrect the arrangement they just cancelled.
    await this.#holds.unstage(pairId);
    // The remaining bytes still do not fit in a day, so the next run will refuse and re-ask — which
    // is exactly right: the user withdrew the answer, so the question comes back.
    this.#scheduler.reset(pairId);
    this.#activity.add({
      level: 'info',
      vaultId,
      pairId,
      message: 'Stopped sending this folder in daily parts',
    });
    this.#statusDirty();
  }

  /**
   * The planning ceiling as a fraction of the daily cap.
   *
   * Clamped rather than trusted: a hand-edited `0` would make every run refuse itself forever, and
   * anything above 1 would put the "never exceed the cap" rule the wrong way round.
   */
  #ceilingFraction(): number {
    const configured = this.#settings.device().quotaCeilingFraction;
    if (typeof configured !== 'number' || !Number.isFinite(configured)) {
      return coreSync.DEFAULT_QUOTA_CEILING_FRACTION;
    }
    return Math.min(1, Math.max(0.05, configured));
  }

  #pairsFor(folders: FolderPair[], pairId: string | undefined): FolderPair[] {
    if (pairId === undefined) return folders;
    const pair = folders.find((candidate) => candidate.id === pairId);
    if (pair === undefined) throw new ControlError('not_found', 'no such folder pair in that vault');
    return [pair];
  }

  /** Refuse to start work that is certain to fail, with the reason the GUI can act on. */
  #assertSyncable(vaultId: string): void {
    const state: VaultState = this.#vaults.state(vaultId);
    if (state === 'ciphertext-only') {
      throw new ControlError('locked', 'this vault has no key on this device — unlock it first');
    }
    if (state === 'locked') throw new ControlError('locked', 'this vault is locked — unlock it first');
    const condition = this.#bridge.condition;
    if (condition === 'logged-out') {
      throw new ControlError('logged_out', 'not logged in to Scramble Cloud');
    }
    // `saturated` is on this list because it is not a fault: the bridge is busy moving the user's
    // data and simply too loaded to answer a health probe (ADR-0011's single core). `status()`
    // already reports it as healthy, so refusing here would reject a manual sync with "the bridge
    // is not running" on a dashboard that says it is.
    if (condition !== 'healthy' && condition !== 'starting' && condition !== 'saturated') {
      throw new ControlError('bridge_down', `the Scramble bridge is ${condition}`);
    }
  }

  // ── DaemonPorts: conflicts ─────────────────────────────────────────────────

  listConflicts(vaultId?: string): SyncConflict[] {
    return this.#conflicts.list(vaultId).map(mapConflict);
  }

  async resolveConflict(
    vaultId: string,
    pairId: string,
    path: string,
    keep: 'local' | 'remote',
  ): Promise<void> {
    await this.#conflicts.resolve(vaultId, pairId, path, keep);
    this.#activity.add({
      level: 'info',
      vaultId,
      pairId,
      message: `Conflict on ${path} resolved — kept the ${keep} version`,
    });
    this.#statusDirty();
  }

  // ── DaemonPorts: settings ──────────────────────────────────────────────────

  getSettings(): { device: unknown; global: unknown } {
    return {
      device: stripSecrets(this.#settings.device()),
      global: stripSecrets(this.#settings.global()),
    };
  }

  async patchSettings(patch: DeviceSettingsPatch): Promise<void> {
    await this.#settings.updateDevice((draft) => {
      if (patch.deviceName !== undefined) draft.deviceName = patch.deviceName;
      if (patch.autoSyncEnabled !== undefined) draft.autoSyncEnabled = patch.autoSyncEnabled;
      if (patch.launchAtLogin !== undefined) draft.launchAtLogin = patch.launchAtLogin;
      if (patch.bandwidthKiBps !== undefined) {
        if (patch.bandwidthKiBps === null || patch.bandwidthKiBps <= 0) delete draft.bandwidthKiBps;
        else draft.bandwidthKiBps = patch.bandwidthKiBps;
      }
      if (patch.quotaCeilingFraction !== undefined) {
        // Clamped on write as well as on read (`#ceilingFraction`). The wire validator already
        // rejects out-of-range values, but a future caller reaching `patchSettings` directly must
        // not be able to persist a `0` that would make every planned run refuse itself forever.
        draft.quotaCeilingFraction = Math.min(1, Math.max(0.05, patch.quotaCeilingFraction));
      }
    });
    if (this.#settings.device().autoSyncEnabled) this.#scheduler.start();
    else this.#scheduler.stop();
    this.#statusDirty();
  }

  // ── DaemonPorts: browsing & diagnostics ────────────────────────────────────

  async listDirectory(path: string): Promise<FsListResult> {
    return listDirectory(path);
  }

  async listRoots(): Promise<FsEntry[]> {
    return listRoots();
  }

  listActivity(vaultId?: string, limit?: number): ActivityEntry[] {
    return this.#activity.list(vaultId, limit);
  }

  /**
   * Measure this device's own bridge throughput (`features/Geek-Mode-Speed-Test`).
   *
   * Refuses while any sync job is running: the probe would compete with real work for the single
   * bridge (ADR-0011 — one bridge per state dir, and its CPU is the ceiling), which both slows the
   * user's actual sync and produces a number that measures contention rather than capacity. A
   * measurement taken under unstated load is exactly the kind of misleading figure this feature is
   * built not to produce.
   */
  async runSpeedTest(probeBytes?: number): Promise<coreDiag.SpeedTestReport> {
    if (this.#speedTestAt !== undefined) {
      const waited = Date.now() - this.#speedTestAt;
      if (waited < SPEEDTEST_COOLDOWN_MS) {
        // Server-side backstop for "explicit user action only, never on a schedule". The disabled
        // button in the GUI is a courtesy; this is the actual guarantee, because every run spends
        // real upload quota and a scripted caller could otherwise loop it at full bridge speed.
        throw new ControlError(
          'busy',
          `a speed test ran ${String(Math.round(waited / 1000))}s ago — each run spends real upload ` +
            `quota, so wait ${String(Math.ceil((SPEEDTEST_COOLDOWN_MS - waited) / 1000))}s`,
        );
      }
    }
    if (this.#engine.jobs().length > 0) {
      throw new ControlError(
        'busy',
        'a sync is running — wait for it to finish, or the speed test would measure contention ' +
          'rather than capacity',
      );
    }
    this.#speedTestAt = Date.now();
    if (!this.#bridge.status().healthy) {
      throw new ControlError('bridge_down', `the Scramble bridge is ${this.#bridge.condition}`);
    }
    const password = await this.#secrets.get(coreTransport.BRIDGE_SECRET_REF);
    if (password === null || password.length === 0) {
      throw new ControlError('bridge_down', 'no Scramble bridge password is stored on this device');
    }
    // Deliberately the PRIMARY bridge, never the farm proxy: the farm fans reads across N bridges,
    // so measuring through it would report aggregate farm throughput, not this machine's per-bridge
    // ceiling — and the ceiling is the number that predicts sync speed.
    const probe = clampSpeedProbe(probeBytes);
    this.#log.info('running a bridge speed test', { probeBytes: probe });
    const samples = await coreDiag.measureBridge(
      { url: this.#bridge.url, user: coreTransport.DEFAULT_BRIDGE_USER, password },
      { probeBytes: probe },
    );
    // Re-checked AFTER the run: the entry guard above cannot prevent the scheduler — which ticks on
    // its own timer and holds the engine directly, bypassing the control handler's mutation queue —
    // from starting a job mid-measurement. That does not risk data (one bridge process serving
    // concurrent requests is normal, supported use; ADR-0011's hazard is two bridge *processes*),
    // but it does silently degrade the numbers, so say so rather than presenting them as capacity.
    const contended = this.#engine.jobs().length > 0;
    this.#activity.add({
      level: 'info',
      message:
        `Speed test: ${samples.map((s) => `${s.leg} ${describeSample(s)}`).join(', ')}` +
        (contended ? ' (a sync started mid-test — numbers reflect contention)' : ''),
    });
    return {
      at: new Date().toISOString(),
      probeBytes: probe,
      samples,
      ...(contended ? { contended: true } : {}),
    };
  }

  async restartBridge(): Promise<BridgeInfo> {
    await this.#bridge.restart();
    try {
      await this.#bridge.waitUntilHealthy(BRIDGE_READY_MS);
      await this.applyRemotes(true);
    } catch (err) {
      this.#log.warn('bridge did not become healthy after a restart', { error: describe(err) });
    }
    this.#statusDirty();
    return mapBridge(this.#bridge.status());
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

async function openSecretStore(
  paths: ConfigPaths,
  config: DaemonConfig,
  log: Logger,
): Promise<SecretStore> {
  const backend = defaultBackend();
  if (backend !== 'encrypted-file') {
    log.info('using the OS keychain for secrets', { backend });
    return createSecretStore({ backend });
  }
  const passphrase = resolveKeystorePassphrase();
  if (passphrase === undefined) {
    throw new Error(
      'No keystore passphrase available. Provide it as a systemd credential ' +
        '(LoadCredentialEncrypted=keystore-pass:…) or in $SCRAMBLESYNC_KEYSTORE_PASSPHRASE.',
    );
  }
  log.info('using the encrypted-file keystore', { path: paths.keystore });
  return createSecretStore({
    backend,
    encryptedFile: {
      path: paths.keystore,
      passphrase,
      // Off by default on purpose: an unexpectedly missing keystore (wrong --config-dir, a share
      // that failed to mount) must fail loudly rather than start a daemon with zero secrets.
      ...(config.bootstrapKeystore ? { createIfMissing: true } : {}),
    },
  });
}

/**
 * The bridge's basic-auth password is generated by the daemon, not chosen by a human: it is a
 * loopback credential nobody ever types, and `scramble-cli webdav` takes it through
 * `SCRAMBLE_WEBDAV_PASSWORD`, so there is no reason for it to be weak or for the user to see it.
 */
async function ensureBridgePassword(secrets: SecretStore, log: Logger): Promise<string> {
  const existing = await secrets.get(coreTransport.BRIDGE_SECRET_REF);
  if (existing !== null && existing.length > 0) return existing;
  const generated = randomBytes(24).toString('base64url');
  await secrets.set(coreTransport.BRIDGE_SECRET_REF, generated);
  log.info('generated a new Scramble bridge password', { ref: coreTransport.BRIDGE_SECRET_REF.key });
  return generated;
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/** `SCRAMBLESYNC_DOWNLOAD_FARM_SIZE` — unset or non-positive means the farm is off (default). No
 * upper bound is enforced here; PERFORMANCE.md's per-device table is operator guidance, not a
 * hard-coded limit, since this is a manual opt-in for now (see the module doc on `#farm`). */
function parseFarmSize(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const size = Number(value);
  return Number.isInteger(size) && size > 0 ? size : undefined;
}

function clampSpeedProbe(requested: number | undefined): number {
  return coreDiag.clampProbeBytes(requested);
}

/** One leg, for the activity feed. A failed leg says so — it never becomes "0 MB/s". */
function describeSample(sample: coreDiag.SpeedSample): string {
  if (!sample.ok || sample.bytesPerSecond === undefined) return 'failed';
  return `${(sample.bytesPerSecond / 1e6).toFixed(1)} MB/s${sample.tooShort ? ' (sample too short)' : ''}`;
}

/**
 * How loudly a finished job should be logged.
 *
 * Three outcomes are deliberately not errors even though they are `ok: false`: a cancel is the
 * user's own doing, a quota wall is a clock, and a plan-required refusal is the safety net working.
 * Painting any of them red teaches the user to ignore the colour that is supposed to mean something
 * actually broke.
 */
function activityLevelFor(result: coreSync.SyncJobResult): 'info' | 'warn' | 'error' {
  if (result.ok) return 'info';
  switch (result.failure) {
    case 'cancelled':
      return 'info';
    case 'quota-plan-required':
    case 'quota-exceeded':
      return 'warn';
    default:
      return 'error';
  }
}

function labelForKind(kind: coreSync.SyncJobKind): string {
  switch (kind) {
    case 'sync':
      return 'Sync';
    case 'backup':
      return 'Backup';
    case 'resync':
      return 'Resync';
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Whether a folder-pair edit invalidates the pair's bisync baseline.
 *
 * True when `remoteSubpath` changes (the baseline describes a different Path2) or `mode` changes
 * (to/from two-way `sync`). Either makes a reused baseline abort every later run as "retryable
 * without --resync", which the engine's own gate cannot detect from the marker file alone — so the
 * daemon drops the baseline on exactly these transitions. Exported for testing.
 */
export function baselineInvalidatedBy(
  before: FolderPair | undefined,
  after: FolderPair,
): boolean {
  if (before === undefined) return false;
  return before.remoteSubpath !== after.remoteSubpath || before.mode !== after.mode;
}

/**
 * Whether two exclude lists would produce the same transfer.
 *
 * Order-insensitive: rclone applies filters as a set, so reordering them changes nothing, and
 * treating a reorder as a change would throw away a valid hold for no reason. Exported for testing.
 */
export function sameExcludes(before: string[] | undefined, after: string[]): boolean {
  if (before === undefined) return after.length === 0;
  if (before.length !== after.length) return false;
  const a = [...before].sort();
  const b = [...after].sort();
  return a.every((value, index) => value === b[index]);
}

/** Run a shutdown step; log and continue on failure. */
async function guard(log: Logger, what: string, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (err) {
    log.warn(`could not ${what}`, { error: describe(err) });
  }
}
