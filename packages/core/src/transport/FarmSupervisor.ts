/**
 * A **download-only** farm of isolated `scramble-cli webdav` bridges — the productionized form of
 * the manually-run PowerShell prototype that measured this live (PERFORMANCE.md / vault
 * `features/Throughput-and-Quota.md`): N isolated bridges, each with its own copy of the Scramble
 * session, scale downloads roughly linearly for a while because `GET`/`PROPFIND` never mutate the
 * account — there is no data-loss failure mode for reads the way there is for concurrent writers
 * sharing state. **"Download-only" is enforced by `BridgeFarmProxy`, not by anything in this class**
 * — see that module's doc for why the enforcement has to live there (rclone's bisync remote carries
 * both directions over one URL; there is no separate remote to route differently upstream of it).
 *
 * ## Why a COPIED session (not a fresh login) is safe here — WITH A HARD CEILING (security review,
 * 2026-07-23: the first cut of this doc overstated this — corrected against PERFORMANCE.md's OWN
 * later, more authoritative finding, not just this class's own reasoning)
 *
 * ADR-0011's core finding is that **concurrent writers sharing one `~/.scramble-cli` state dir**
 * corrupt the client-side file index — a shared *upload* session raced against itself and lost 22 of
 * 24 files with zero server-side errors. That part is about mutation, not isolation per se, and each
 * bridge here gets its OWN copy of the session (never a shared directory). But copied sessions are
 * **not unconditionally safe for reads either** — PERFORMANCE.md's own "THE DEFINITIVE FOUNDATION"
 * section (the corrected, later analysis in the same document) traces the measured **N=6 download
 * failure** (1 file dropped, throughput collapsed to ~1.8 MB/s) to the exact same root cause as the
 * historical 22/24 upload loss: a copied session shares one server-side rolling `SessionKey`
 * lineage, and when one bridge's traffic rotates it, sibling bridges holding the stale copy get
 * cross-invalidated. The measured **reliable** ceiling for a copied-session download farm is N≈3–4
 * (noisy above that); {@link MAX_FARM_SIZE} enforces this rather than trusting the caller to have
 * read the fine print. A fresh `scramble-cli login` per bridge (a distinct server session each) is
 * what removes this ceiling and is what the *upload* farm needs — deliberately NOT built here, see
 * `BundlePatcher.ts`'s sibling module doc: that needs a live, staged canary against the real account.
 *
 * ## What this class does NOT do
 *
 * It does not touch `SyncEngine`, `args.ts`, or any bisync/ADR-0005 safety logic, and it does not
 * itself decide what's safe to route to a farm bridge — `BridgeFarmProxy` (the sibling module) is
 * both what makes the farm invisible to rclone (one WebDAV endpoint) AND the actual enforcement point
 * for read-only-ness. This class is purely: spin up N `BridgeSupervisor`s pointed at N loopback
 * ports, each with its own copy of the session state, and report their health.
 */

import { cp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import {
  BridgeSupervisor,
  DEFAULT_BRIDGE_HOST,
  type BridgeCondition,
  type UpstreamProbe,
} from './BridgeSupervisor.js';
import type { SecretRef, SecretStore } from '../secrets/SecretStore.js';

/**
 * The subfolder `scramble-cli` creates its session/cache under, inside whatever directory
 * `HOME`/`USERPROFILE` point at (CODEBASE.md gotcha: "the bridge then keeps its Scramble session
 * under `<stateHome>/.scramble-cli`"). Copying exactly this subfolder — never the whole source
 * directory — matters because in the non-isolated case the "primary session home" IS the real OS
 * home directory, which holds far more than scramble-cli's state.
 */
export const SCRAMBLE_CLI_STATE_SUBDIR = '.scramble-cli';

/** Ask the OS for a free loopback TCP port. Duplicated from `packages/daemon/src/freePort.ts`
 * deliberately — `core` must never depend on `daemon` — same pattern as `BridgeStatus`/`BridgeInfo`. */
export async function freeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('could not determine a free port')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Hard ceiling on farm size — see the module doc's "hard ceiling" section. This is not a performance
 * tuning knob to raise later without new measurement: above this, the SAME copied-session mechanism
 * that makes the farm safe at all stops being reliable (PERFORMANCE.md's measured N=6 download
 * failure). Raising it requires either re-measuring a higher reliable N, or the fresh-login upload-
 * farm work landing first.
 */
export const MAX_FARM_SIZE = 4;

/** One farm member: its bridge, and the (health-aware) URL `BridgeFarmProxy` should route to. */
export interface FarmBackend {
  id: number;
  url: string;
  healthy: boolean;
  condition: BridgeCondition;
}

export interface FarmSupervisorOptions {
  /** Where the shared webdav basic-auth password comes from — same secret for every slot; it is a
   * loopback-only credential, not the Scramble account password. */
  secrets: SecretStore;
  secretRef?: SecretRef;
  /** Number of bridges, capped at {@link MAX_FARM_SIZE} — see the module doc. Callers should size
   * this from the device table in PERFORMANCE.md, which tops out at the same ceiling. */
  size: number;
  /** Directory containing the CURRENT session to copy from (isolated `stateHome`, or the real OS
   * home directory when the primary bridge is not isolated — either way, only its
   * `.scramble-cli` subfolder is ever read). */
  primarySessionHome: string;
  /** Each slot's isolated state dir is created at `<farmRoot>/slot-<id>`. */
  farmRoot: string;
  binary?: string;
  prefixArgs?: readonly string[];
  host?: string;
  username?: string;
  /** Injectable. Default {@link freeLoopbackPort}. */
  portProvider?: () => Promise<number>;
  /** Injectable — copies the session subfolder into a slot's isolated state dir. Default: `fs.cp`
   * of `<primarySessionHome>/.scramble-cli` to `<slotHome>/.scramble-cli`, recursive, overwriting. */
  copySession?: (fromHome: string, toHome: string) => Promise<void>;
  healthCheckIntervalMs?: number;
  probeTimeoutMs?: number;
  /**
   * Whether a sync job is currently moving bytes. Passed straight through to every slot.
   *
   * A farm exists precisely so that N bridges run flat out at once, so its slots are the *most*
   * likely to time out a health probe while perfectly healthy. Without this they would take the
   * "silence means wedged" path and restart each other mid-transfer — the failure the single-bridge
   * `saturated` condition was added to prevent, multiplied by N.
   */
  isTransferring?: () => boolean;
  /** Passed straight through to every slot's `BridgeSupervisor` — injectable for tests. */
  fetchImpl?: typeof fetch;
  /**
   * Passed to every slot so a Scramble outage reads `upstream-down` there too instead of each slot
   * restart-looping on the empty 500 it relays (2026-10-21). Same contract as
   * `BridgeSupervisorOptions.upstreamProbe`; unset = never asked.
   */
  upstreamProbe?: () => Promise<UpstreamProbe>;
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };
}

const nullLogger = { info: (): void => {}, warn: (): void => {} };

async function defaultCopySession(fromHome: string, toHome: string): Promise<void> {
  const from = join(fromHome, SCRAMBLE_CLI_STATE_SUBDIR);
  const to = join(toHome, SCRAMBLE_CLI_STATE_SUBDIR);
  // Remove the destination first rather than overlaying: `cp(..., {force:true})` overwrites files
  // present in `from` but never deletes ones that aren't (a file removed from the source session
  // between daemon restarts would otherwise linger in every slot's copy forever — security review,
  // 2026-07-23). This also means each slot's copy always exactly mirrors the current source.
  await rm(to, { recursive: true, force: true });
  await cp(from, to, { recursive: true });
}

export interface FarmSupervisorEvents {
  /** Emitted whenever any backend's condition changes — `BridgeFarmProxy` listens to re-poll `backends()`. */
  change: [];
}

/**
 * Owns N isolated download bridges. `start()` provisions every slot (copies the session, spawns the
 * bridge, waits for it to answer) before resolving; a slot that fails to come up is reported unhealthy
 * rather than aborting the whole farm — a farm of N-1 working bridges is strictly better than none.
 */
export class FarmSupervisor extends EventEmitter<FarmSupervisorEvents> {
  readonly #opts: Required<
    Pick<FarmSupervisorOptions, 'size' | 'primarySessionHome' | 'farmRoot' | 'host' | 'username' | 'healthCheckIntervalMs' | 'probeTimeoutMs' | 'isTransferring'>
  > & {
    secrets: SecretStore;
    secretRef: SecretRef | undefined;
    binary: string | undefined;
    prefixArgs: readonly string[];
    portProvider: () => Promise<number>;
    copySession: (fromHome: string, toHome: string) => Promise<void>;
    fetchImpl: typeof fetch | undefined;
    upstreamProbe: (() => Promise<UpstreamProbe>) | undefined;
    logger: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };
  };

  #bridges: BridgeSupervisor[] = [];
  #started = false;

  constructor(options: FarmSupervisorOptions) {
    super();
    if (!Number.isInteger(options.size) || options.size < 1) {
      throw new Error(`FarmSupervisor size must be a positive integer, got ${String(options.size)}`);
    }
    if (options.size > MAX_FARM_SIZE) {
      throw new Error(
        `FarmSupervisor size ${String(options.size)} exceeds MAX_FARM_SIZE (${String(MAX_FARM_SIZE)}) — ` +
          'a copied-session download farm is only measured reliable up to this ceiling; see the module doc.',
      );
    }
    this.#opts = {
      secrets: options.secrets,
      secretRef: options.secretRef,
      size: options.size,
      primarySessionHome: options.primarySessionHome,
      farmRoot: options.farmRoot,
      binary: options.binary,
      prefixArgs: options.prefixArgs ?? [],
      host: options.host ?? DEFAULT_BRIDGE_HOST,
      username: options.username ?? 'admin',
      portProvider: options.portProvider ?? freeLoopbackPort,
      copySession: options.copySession ?? defaultCopySession,
      healthCheckIntervalMs: options.healthCheckIntervalMs ?? 15_000,
      probeTimeoutMs: options.probeTimeoutMs ?? 5_000,
      isTransferring: options.isTransferring ?? ((): boolean => false),
      fetchImpl: options.fetchImpl,
      upstreamProbe: options.upstreamProbe,
      logger: options.logger ?? nullLogger,
    };
  }

  get size(): number {
    return this.#bridges.length;
  }

  /** Current health-aware routing table. Never throws; a slot that never came up is just unhealthy. */
  backends(): FarmBackend[] {
    return this.#bridges.map((bridge, id) => {
      const status = bridge.status();
      return { id, url: bridge.url, healthy: status.healthy, condition: status.condition };
    });
  }

  /** Best-effort synchronous SIGKILL of every slot's process tree — the farm's equivalent of
   * `BridgeSupervisor.process.killTreeSync()`, for the same `process.exit()`/second-Ctrl-C backstop
   * reason documented on `Daemon.killChildrenNow()`. Safe after a clean `stop()` (no-ops). */
  killAllTreesSync(): void {
    for (const bridge of this.#bridges) bridge.process?.killTreeSync();
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;

    const provisioned = await Promise.all(
      Array.from({ length: this.#opts.size }, (_, id) => this.#provisionSlot(id)),
    );
    this.#bridges = provisioned;

    await Promise.all(
      this.#bridges.map(async (bridge, id) => {
        try {
          await bridge.waitUntilHealthy(30_000);
        } catch (err) {
          this.#opts.logger.warn('farm slot did not become healthy in time', {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );

    const healthy = this.backends().filter((b) => b.healthy).length;
    this.#opts.logger.info('download farm started', { size: this.#opts.size, healthy });
  }

  async stop(): Promise<void> {
    if (!this.#started) return;
    this.#started = false;
    const size = this.#bridges.length;
    await Promise.all(this.#bridges.map((bridge) => bridge.stop()));
    this.#bridges = [];
    // Session material was copied onto disk for every slot (security review, 2026-07-23: previously
    // left behind indefinitely once the farm stopped or was disabled) — remove it now that the
    // bridges that needed it are gone. Best-effort: a stale slot directory is a hygiene issue, not a
    // reason to make stop() itself fail.
    await Promise.all(
      Array.from({ length: size }, (_, id) =>
        rm(join(this.#opts.farmRoot, `slot-${String(id)}`), { recursive: true, force: true }).catch((err: unknown) => {
          this.#opts.logger.warn('could not clean up a farm slot directory', {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      ),
    );
  }

  async #provisionSlot(id: number): Promise<BridgeSupervisor> {
    const stateHome = join(this.#opts.farmRoot, `slot-${String(id)}`);
    await mkdir(stateHome, { recursive: true, ...(process.platform === 'win32' ? {} : { mode: 0o700 }) });
    try {
      await this.#opts.copySession(this.#opts.primarySessionHome, stateHome);
    } catch (err) {
      // A slot that can't copy the session cannot log in — report it, but let the farm keep going
      // with whichever slots DID provision; see the class doc on partial-farm degradation.
      this.#opts.logger.warn('farm slot could not copy the Scramble session; it will stay unhealthy', {
        id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const port = await this.#opts.portProvider();
    const bridge = new BridgeSupervisor({
      secrets: this.#opts.secrets,
      ...(this.#opts.secretRef !== undefined ? { secretRef: this.#opts.secretRef } : {}),
      ...(this.#opts.binary !== undefined ? { binary: this.#opts.binary } : {}),
      prefixArgs: this.#opts.prefixArgs,
      stateHome,
      host: this.#opts.host,
      port,
      username: this.#opts.username,
      healthCheckIntervalMs: this.#opts.healthCheckIntervalMs,
      probeTimeoutMs: this.#opts.probeTimeoutMs,
      isTransferring: this.#opts.isTransferring,
      ...(this.#opts.fetchImpl !== undefined ? { fetchImpl: this.#opts.fetchImpl } : {}),
      ...(this.#opts.upstreamProbe !== undefined ? { upstreamProbe: this.#opts.upstreamProbe } : {}),
    });
    bridge.on('state', () => this.emit('change'));
    try {
      await bridge.start();
    } catch (err) {
      this.#opts.logger.warn('farm slot failed to start', { id, error: err instanceof Error ? err.message : String(err) });
    }
    return bridge;
  }
}
