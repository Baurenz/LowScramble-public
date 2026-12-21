/**
 * The `ControlHandler` — every `ControlRequest` op, and nothing else.
 *
 * Three properties this file is responsible for:
 *
 * 1. **Total coverage, enforced by the compiler.** The `switch` ends in a `never` check and
 *    {@link CONTROL_OPS} is cross-checked against `ControlOp` in both directions, so adding a
 *    variant to the contract breaks the build here instead of silently 404-ing at runtime.
 * 2. **Nothing reaches a port unvalidated.** The request arrives as `JSON.parse`d attacker-shaped
 *    data that TypeScript merely *asserts* is a `ControlRequest`. Every field is re-checked at
 *    runtime — types, lengths, enums, NUL bytes — before any of it becomes a filesystem path, an
 *    rclone argument, or a settings write.
 * 3. **A chatty client cannot wedge the daemon.** A token bucket bounds request rate, a semaphore
 *    bounds concurrency, and every mutating op is serialised through one queue with a bounded
 *    depth — so twenty simultaneous `vault.create`s become twenty sequential ones, not twenty
 *    interleaved writers to `global.json`.
 *
 * Errors never carry a stack trace or an internal path (see `errors.ts`); anything unrecognised is
 * logged with a short reference and reported as `internal`.
 */

import type {
  BackupRetention,
  ControlErrorCode,
  ControlHandler,
  ControlOp,
  ControlRequest,
  ControlRequestMeta,
  ControlResponse,
  DeviceSettingsPatch,
  DirectFolderAddInput,
  DirectFolderPatch,
  DirectTargetCreateInput,
  DirectTargetPatch,
  FolderAddInput,
  FolderPatch,
  MachineBackupCreateInput,
  MachineBackupExecutor,
  MachineBackupPatch,
  MachineOs,
  ProofTier,
  QuotaChoice,
  RestoreProofReport,
  VaultCreateInput,
  VaultPatch,
} from '@lowscramble/ipc';
import type { CryptOptions, UploadPriority, VaultMode } from '@lowscramble/core';
// Values, not types: the two brake floors are re-checked here so a bad number is refused at the
// wire before it ever reaches core's own validation — and there is exactly one definition of them.
import {
  MIN_DAILY_BUDGET_BYTES,
  MIN_RESERVE_BYTES,
  MAX_BURST_WINDOW_MINUTES,
  normaliseLocalPath,
} from '@lowscramble/core';
import { ControlError, toControlError } from './errors.js';
import { nullLogger, type LoggerLike } from './logging.js';
import type { DaemonPorts } from './ports.js';

/**
 * Every op the handler implements. Cross-checked against the contract below, so this list can
 * never drift from `ControlRequest` in either direction without a compile error.
 */
export const CONTROL_OPS = [
  'status',
  'login',
  'login.verify',
  'logout',
  'vault.list',
  'vault.create',
  'vault.update',
  'vault.delete',
  'vault.unlock',
  'vault.lock',
  'folder.add',
  'folder.update',
  'folder.remove',
  'sync.now',
  'sync.cancel',
  'sync.resync',
  'sync.decide',
  'sync.unstage',
  'direct.target.list',
  'direct.target.create',
  'direct.target.update',
  'direct.target.remove',
  'direct.folder.add',
  'direct.folder.update',
  'direct.folder.remove',
  'direct.sync.now',
  'direct.sync.cancel',
  'direct.sync.resync',
  'backup.list',
  'backup.create',
  'backup.update',
  'backup.proof',
  'backup.remove',
  'backup.now',
  'backup.cancel',
  'network.status',
  'network.decide',
  'backup.restorePoints',
  'backup.browse',
  'backup.restore',
  'backup.restore.cancel',
  'conflict.list',
  'conflict.resolve',
  'settings.get',
  'settings.set',
  'fs.list',
  'fs.roots',
  'activity.list',
  'bridge.restart',
  'daemon.shutdown',
  'diag.speedtest',
] as const satisfies readonly ControlOp[];

type ListedOp = (typeof CONTROL_OPS)[number];
/** Compile-time proof that the list covers the contract exhaustively (the reverse is `satisfies`). */
type MissingOps = Exclude<ControlOp, ListedOp>;
const _opsAreExhaustive: MissingOps extends never ? true : false = true;
void _opsAreExhaustive;

const OP_SET = new Set<string>(CONTROL_OPS);

/** Ops that change persistent state; serialised so concurrent clients cannot interleave writes. */
const MUTATING_OPS = new Set<ControlOp>([
  'login',
  'login.verify',
  'logout',
  'vault.create',
  'vault.update',
  'vault.delete',
  'vault.unlock',
  'vault.lock',
  'folder.add',
  'folder.update',
  'folder.remove',
  'sync.resync',
  // Writes the hold file and can spawn a capped run. Serialising it is also what makes two clients
  // answering the same hold safe: the second gets a clean `not_found` instead of racing the first.
  'sync.decide',
  // Writes the hold file too — and must not interleave with the `sync.decide` that set the staging.
  'sync.unstage',
  'direct.target.create',
  'direct.target.update',
  'direct.target.remove',
  'direct.folder.add',
  'direct.folder.update',
  'direct.folder.remove',
  // Writes a fresh bisync baseline for a two-way direct pair — same reason `sync.resync` is here.
  'direct.sync.resync',
  'backup.create',
  'backup.update',
  // Writes the machine record; serialised so two reporters cannot interleave their appends.
  'backup.proof',
  'backup.remove',
  // `backup.now` writes the run record and spends real upload allowance; `backup.cancel` must not
  // interleave with the `backup.now` that started the run it is trying to stop.
  'backup.now',
  'backup.cancel',
  // Writes the gate file and releases machines refused for the metered link; serialised so two
  // answers (two windows open) cannot interleave their reads and writes.
  'network.decide',
  // A restore writes to the filesystem and monopolises the repository connection, so it is
  // serialised exactly like `backup.now` — two concurrent restores into overlapping targets would
  // race each other file by file, and `backup.restore.cancel` must not interleave with the
  // `backup.restore` that started the run it is trying to stop.
  'backup.restore',
  'backup.restore.cancel',
  'conflict.resolve',
  'settings.set',
  'bridge.restart',
  'daemon.shutdown',
  // Not a settings write, but it spends real upload quota and monopolises the one bridge — so it
  // is serialised like a mutation (never two at once) and refused during a graceful shutdown.
  'diag.speedtest',
]);

// ── limits ─────────────────────────────────────────────────────────────────────

const MAX_ID_CHARS = 200;
const MAX_NAME_CHARS = 200;
const MAX_PATH_CHARS = 4_096;
const MAX_PASSPHRASE_CHARS = 4_096;
const MAX_EXCLUDES = 200;
const MAX_EXCLUDE_CHARS = 1_024;
const MAX_ACTIVITY_LIMIT = 500;
/** A retention window of five points needs nothing like this; the cap is only anti-abuse. */
const MAX_RESTORE_POINT_LIMIT = 1_000;
/**
 * Entries one `backup.browse` may return.
 *
 * A directory listing, not a tree walk: `C:\Windows\System32` alone holds tens of thousands of
 * files, and every entry crosses the control API and then the renderer. A client pages by browsing
 * into a subdirectory, which is also the only shape `restic ls` answers cheaply.
 */
const MAX_SNAPSHOT_ENTRIES = 5_000;
/** Paths one restore may name. Each becomes an `--include` on a command line. */
const MAX_RESTORE_INCLUDES = 200;
/** Source paths for one machine. A whole-machine backup normally has exactly one. */
const MAX_SOURCE_PATHS = 64;
/** 1 TB — far beyond any daily account cap, so anything larger is a typo, not a budget. */
const MAX_BACKUP_BYTES = 1024 ** 4;
/** restic's retention counters. Ten years of dailies is already absurd. */
const MAX_RETENTION_COUNT = 3_650;
/** One year — an interval beyond this is a typo, not a schedule. */
const MAX_INTERVAL_SECONDS = 31_536_000;
const MAX_BANDWIDTH_KIBPS = 10 ** 9;
/** `daemon.shutdown`'s drain window. Default 2 minutes; capped at 15 — long enough for a real
 * file transfer to finish, short enough that a caller can never turn this into an effectively
 * unbounded hang. */
const DEFAULT_SHUTDOWN_DRAIN_MS = 120_000;
const MIN_SHUTDOWN_DRAIN_MS = 0;
const MAX_SHUTDOWN_DRAIN_MS = 900_000;
/** `DirectTargetPatch` fields that decide WHERE an ssh connection goes (ADR-0007, events). */
const TARGET_CONNECTION_FIELDS = ['host', 'port', 'sshUser', 'sshKeyPath', 'knownHostsFile'] as const;
/** Mirrors `core`'s own `MAX_PROBE_BYTES` — the probe spends real upload quota (ADR-0011). */
const MAX_SPEEDTEST_PROBE_BYTES = 64 * 1024 * 1024;

export interface ControlHandlerOptions {
  ports: DaemonPorts;
  logger?: LoggerLike;
  now?: () => number;
  /** Requests executing at once before further ones are rejected as `busy`. Default 16. */
  maxInFlight?: number;
  /** Mutating requests waiting on the serialiser before further ones are `busy`. Default 32. */
  maxQueuedMutations?: number;
  /** Token bucket. Default: 120 burst, 60/s sustained. */
  rate?: { capacity?: number; refillPerSecond?: number };
}

export function createControlHandler(options: ControlHandlerOptions): ControlHandler {
  const ports = options.ports;
  const log = options.logger ?? nullLogger;
  const now = options.now ?? ((): number => Date.now());
  const maxInFlight = Math.max(1, options.maxInFlight ?? 16);
  const bucket = new TokenBucket({
    capacity: options.rate?.capacity ?? 120,
    refillPerSecond: options.rate?.refillPerSecond ?? 60,
    now,
  });
  const mutations = new Serialiser(Math.max(1, options.maxQueuedMutations ?? 32));
  let inFlight = 0;

  return async function handle(raw: ControlRequest, meta?: ControlRequestMeta): Promise<ControlResponse> {
    // Fail closed: a caller that does not say where the request came from is treated as remote.
    const transport = meta?.transport ?? 'tcp';
    const op = (raw as { op?: unknown } | null | undefined)?.op;
    if (typeof op !== 'string' || !OP_SET.has(op)) {
      return fail('bad_request', `unknown control op ${JSON.stringify(String(op))}`);
    }
    if (!bucket.take()) {
      return fail('busy', 'too many control requests — slow down');
    }
    if (inFlight >= maxInFlight) {
      return fail('busy', 'the daemon is already handling as many requests as it will accept');
    }

    // A graceful shutdown drains for up to 15 minutes while an in-flight sync finishes. Nothing may
    // change persistent state in that window — and in particular `vault.lock`/`vault.delete`/
    // `folder.remove`/`sync.cancel` all reach `SyncEngine.cancel*()`, which would kill the very job
    // the drain exists to protect. Reads stay available so a client can still see what is happening.
    if (op !== 'daemon.shutdown' && MUTATING_OPS.has(op as ControlOp) && ports.isShuttingDown()) {
      return fail('busy', 'the daemon is shutting down — it will not accept changes until it restarts');
    }

    inFlight += 1;
    try {
      const request = raw;
      const run = async (): Promise<ControlResponse> => ok(await dispatch(ports, request, transport));
      const response = MUTATING_OPS.has(op as ControlOp) ? await mutations.run(run) : await run();
      return response;
    } catch (err) {
      const mapped = toControlError(err);
      if (mapped.ref !== undefined) {
        // The client gets a reference; the operator gets the real thing, redacted by the logger.
        log.error('control request failed', {
          op,
          code: mapped.code,
          ref: mapped.ref,
          error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        });
        return fail(mapped.code, `${mapped.message} (ref ${mapped.ref})`);
      }
      log.debug('control request rejected', { op, code: mapped.code });
      return fail(mapped.code, mapped.message);
    } finally {
      inFlight -= 1;
    }
  };
}

function ok(data: unknown): ControlResponse {
  return { ok: true, data };
}

function fail(code: ControlErrorCode, message: string): ControlResponse {
  return { ok: false, error: { code, message } };
}

/**
 * The op switch. Returns the `ControlResultMap` payload for the op; throwing is the only way to
 * report failure, so every error takes the one mapping path in `createControlHandler`.
 */
async function dispatch(
  ports: DaemonPorts,
  request: ControlRequest,
  transport: ControlRequestMeta['transport'],
): Promise<unknown> {
  switch (request.op) {
    case 'status':
      return ports.status();

    case 'login': {
      const email = str(request.email, 'email', MAX_NAME_CHARS);
      if (email.startsWith('-')) {
        // The email becomes argv for `scramble-cli login -u <email>`; a leading dash would be
        // parsed as a flag rather than a value.
        throw new ControlError('bad_request', 'email must not start with "-"');
      }
      const password = secret(request.password, 'password');
      return ports.login(email, password);
    }

    case 'login.verify': {
      const code = str(request.code, 'code', 32);
      await ports.loginVerify(code);
      return { ok: true } as const;
    }

    case 'logout':
      await ports.logout();
      return { ok: true } as const;

    case 'vault.list':
      return { vaults: ports.listVaults() };

    case 'vault.create':
      return { vault: await ports.createVault(vaultCreateInput(request.input)) };

    case 'vault.update':
      return {
        vault: await ports.updateVault(str(request.vaultId, 'vaultId', MAX_ID_CHARS), vaultPatch(request.patch)),
      };

    case 'vault.delete':
      await ports.deleteVault(
        str(request.vaultId, 'vaultId', MAX_ID_CHARS),
        bool(request.deleteRemote, 'deleteRemote'),
      );
      return { ok: true } as const;

    case 'vault.unlock':
      return {
        state: await ports.unlockVault(
          str(request.vaultId, 'vaultId', MAX_ID_CHARS),
          secret(request.passphrase, 'passphrase'),
        ),
      };

    case 'vault.lock':
      return { state: await ports.lockVault(str(request.vaultId, 'vaultId', MAX_ID_CHARS)) };

    case 'folder.add':
      return { pair: await ports.addFolder(folderAddInput(request.input)) };

    case 'folder.update':
      return {
        pair: await ports.updateFolder(
          str(request.vaultId, 'vaultId', MAX_ID_CHARS),
          str(request.pairId, 'pairId', MAX_ID_CHARS),
          folderPatch(request.patch),
        ),
      };

    case 'folder.remove':
      await ports.removeFolder(
        str(request.vaultId, 'vaultId', MAX_ID_CHARS),
        str(request.pairId, 'pairId', MAX_ID_CHARS),
      );
      return { ok: true } as const;

    case 'sync.now':
      return {
        jobIds: await ports.syncNow(
          str(request.vaultId, 'vaultId', MAX_ID_CHARS),
          optStr(request.pairId, 'pairId', MAX_ID_CHARS),
        ),
      };

    case 'sync.cancel':
      return {
        cancelled: await ports.cancelSync(
          str(request.vaultId, 'vaultId', MAX_ID_CHARS),
          optStr(request.pairId, 'pairId', MAX_ID_CHARS),
        ),
      };

    case 'sync.resync':
      return {
        jobId: await ports.resync(
          str(request.vaultId, 'vaultId', MAX_ID_CHARS),
          str(request.pairId, 'pairId', MAX_ID_CHARS),
        ),
      };

    case 'sync.decide':
      return ports.decideQuotaPlan(
        str(request.vaultId, 'vaultId', MAX_ID_CHARS),
        str(request.pairId, 'pairId', MAX_ID_CHARS),
        quotaChoice(request.choice),
      );

    case 'sync.unstage':
      await ports.stopStaging(
        str(request.vaultId, 'vaultId', MAX_ID_CHARS),
        str(request.pairId, 'pairId', MAX_ID_CHARS),
      );
      return { ok: true } as const;

    case 'direct.target.list':
      return { targets: await ports.listDirectTargets() };

    case 'direct.target.create':
      return { target: await ports.createDirectTarget(directTargetCreateInput(request.input)) };

    case 'direct.target.update': {
      const targetId = str(request.targetId, 'targetId', MAX_ID_CHARS);
      const patch = directTargetPatch(request.patch);
      // ADR-0007: re-pointing a target that an `events` block uses re-points a remote command
      // (the hint `wait`, the stored after-change line) at a host the caller picks.
      if (
        transport !== 'unix' &&
        TARGET_CONNECTION_FIELDS.some((f) => f in patch) &&
        ports.directTargetUsedByEvents(targetId)
      ) {
        throw new ControlError(
          'unauthorized',
          'this target is used by event-triggered sync; its connection (host, port, user, key, ' +
            'known_hosts) can only be changed over the local control socket',
        );
      }
      return { target: await ports.updateDirectTarget(targetId, patch) };
    }

    case 'direct.target.remove': {
      const targetId = str(request.targetId, 'targetId', MAX_ID_CHARS);
      if (transport !== 'unix' && ports.directTargetUsedByEvents(targetId)) {
        throw new ControlError(
          'unauthorized',
          'this target is used by event-triggered sync and can only be removed over the local control socket',
        );
      }
      await ports.removeDirectTarget(targetId);
      return { ok: true } as const;
    }

    case 'direct.folder.add':
      return { pair: await ports.addDirectFolder(directFolderAddInput(request.input)) };

    case 'direct.folder.update':
      // ADR-0007: the tailnet listener is a remote control surface. The `events` block decides
      // which host runs which remote command (even without a `command` key: the hint target runs
      // `lowhint wait`, afterChange.targetId receives the stored line), so ANY change to it —
      // including `null` — is local socket/pipe only. Checked on the RAW request.
      if (
        transport !== 'unix' &&
        typeof request.patch === 'object' &&
        request.patch !== null &&
        'events' in request.patch
      ) {
        throw new ControlError(
          'unauthorized',
          'event-triggered sync settings can only be changed over the local control socket, not ' +
            'over the network',
        );
      }
      return {
        pair: await ports.updateDirectFolder(
          str(request.targetId, 'targetId', MAX_ID_CHARS),
          str(request.pairId, 'pairId', MAX_ID_CHARS),
          directFolderPatch(request.patch),
        ),
      };

    case 'direct.folder.remove':
      await ports.removeDirectFolder(
        str(request.targetId, 'targetId', MAX_ID_CHARS),
        str(request.pairId, 'pairId', MAX_ID_CHARS),
      );
      return { ok: true } as const;

    case 'direct.sync.now':
      return {
        jobIds: await ports.directSyncNow(
          str(request.targetId, 'targetId', MAX_ID_CHARS),
          optStr(request.pairId, 'pairId', MAX_ID_CHARS),
        ),
      };

    case 'direct.sync.cancel':
      return {
        cancelled: await ports.directCancelSync(
          str(request.targetId, 'targetId', MAX_ID_CHARS),
          optStr(request.pairId, 'pairId', MAX_ID_CHARS),
        ),
      };

    case 'direct.sync.resync':
      return {
        jobId: await ports.directResync(
          str(request.targetId, 'targetId', MAX_ID_CHARS),
          str(request.pairId, 'pairId', MAX_ID_CHARS),
        ),
      };

    case 'backup.list':
      return { machines: await ports.listMachineBackups() };

    case 'backup.create':
      return { machine: await ports.createMachineBackup(machineBackupCreateInput(request.input)) };

    case 'backup.update':
      return {
        machine: await ports.updateMachineBackup(
          str(request.machineId, 'machineId', MAX_ID_CHARS),
          machineBackupPatch(request.patch),
        ),
      };

    case 'backup.proof':
      return {
        proof: await ports.recordMachineProof(
          str(request.machineId, 'machineId', MAX_ID_CHARS),
          restoreProofReport(request.proof),
        ),
      };

    case 'backup.remove':
      await ports.removeMachineBackup(str(request.machineId, 'machineId', MAX_ID_CHARS));
      return { ok: true } as const;

    case 'backup.now':
      return { runId: await ports.runMachineBackup(str(request.machineId, 'machineId', MAX_ID_CHARS)) };

    case 'backup.cancel':
      return {
        cancelled: await ports.cancelMachineBackup(str(request.machineId, 'machineId', MAX_ID_CHARS)),
      };

    case 'network.status':
      return { network: await ports.networkStatus() };

    case 'network.decide': {
      const choice = request.choice;
      if (choice !== 'allow' && choice !== 'wait' && choice !== 'trust-network') {
        throw new ControlError('bad_request', 'choice must be allow, wait or trust-network');
      }
      // A cap only means something for `allow`; accepting it elsewhere would be a silent no-op.
      const capBytes = optInt(request.capBytes, 'capBytes', 1, 2 ** 50);
      if (capBytes !== undefined && choice !== 'allow') {
        throw new ControlError('bad_request', 'capBytes only applies to choice "allow"');
      }
      const expectedNetwork = optStr(request.expectedNetwork, 'expectedNetwork', 200);
      if (expectedNetwork !== undefined && choice !== 'trust-network') {
        throw new ControlError('bad_request', 'expectedNetwork only applies to choice "trust-network"');
      }
      return { network: await ports.networkDecide(choice, capBytes, expectedNetwork) };
    }

    case 'backup.restorePoints': {
      const machineId = str(request.machineId, 'machineId', MAX_ID_CHARS);
      return {
        machineId,
        restorePoints: await ports.listRestorePoints(
          machineId,
          optInt(request.limit, 'limit', 1, MAX_RESTORE_POINT_LIMIT),
        ),
      };
    }

    case 'backup.browse': {
      const machineId = str(request.machineId, 'machineId', MAX_ID_CHARS);
      return ports.browseRestorePoint({
        machineId,
        snapshotId: str(request.snapshotId, 'snapshotId', MAX_ID_CHARS),
        ...(request.path !== undefined ? { path: str(request.path, 'path', MAX_PATH_CHARS) } : {}),
        ...(optInt(request.limit, 'limit', 1, MAX_SNAPSHOT_ENTRIES) !== undefined
          ? { limit: optInt(request.limit, 'limit', 1, MAX_SNAPSHOT_ENTRIES) as number }
          : {}),
      });
    }

    case 'backup.restore': {
      const include = optRestorePaths(request.include, 'include');
      return ports.restoreFromBackup({
        machineId: str(request.machineId, 'machineId', MAX_ID_CHARS),
        snapshotId: str(request.snapshotId, 'snapshotId', MAX_ID_CHARS),
        target: absolutePath(request.target, 'target'),
        ...(include !== undefined ? { include } : {}),
        ...(optBool(request.dryRun, 'dryRun') !== undefined ? { dryRun: request.dryRun as boolean } : {}),
        ...(optBool(request.verify, 'verify') !== undefined ? { verify: request.verify as boolean } : {}),
        ...(optBool(request.allowNonEmpty, 'allowNonEmpty') !== undefined
          ? { allowNonEmpty: request.allowNonEmpty as boolean }
          : {}),
      });
    }

    case 'backup.restore.cancel':
      return { cancelled: await ports.cancelRestore(str(request.machineId, 'machineId', MAX_ID_CHARS)) };

    case 'conflict.list':
      return { conflicts: ports.listConflicts(optStr(request.vaultId, 'vaultId', MAX_ID_CHARS)) };

    case 'conflict.resolve': {
      const keep = request.keep;
      if (keep !== 'local' && keep !== 'remote') {
        throw new ControlError('bad_request', 'keep must be "local" or "remote"');
      }
      await ports.resolveConflict(
        str(request.vaultId, 'vaultId', MAX_ID_CHARS),
        str(request.pairId, 'pairId', MAX_ID_CHARS),
        str(request.path, 'path', MAX_PATH_CHARS),
        keep,
      );
      return { ok: true } as const;
    }

    case 'settings.get':
      return ports.getSettings();

    case 'settings.set':
      return ports.patchSettings(settingsPatch(request.patch));

    case 'fs.list':
      return ports.listDirectory(str(request.path, 'path', MAX_PATH_CHARS));

    case 'fs.roots':
      return { roots: await ports.listRoots() };

    case 'activity.list':
      return {
        entries: ports.listActivity(
          optStr(request.vaultId, 'vaultId', MAX_ID_CHARS),
          optInt(request.limit, 'limit', 1, MAX_ACTIVITY_LIMIT),
        ),
      };

    case 'bridge.restart':
      return { bridge: await ports.restartBridge() };

    case 'diag.speedtest':
      return {
        report: await ports.runSpeedTest(
          optInt(request.probeBytes, 'probeBytes', 1, MAX_SPEEDTEST_PROBE_BYTES),
        ),
      };

    case 'daemon.shutdown':
      return ports.requestGracefulShutdown(
        optInt(request.timeoutMs, 'timeoutMs', MIN_SHUTDOWN_DRAIN_MS, MAX_SHUTDOWN_DRAIN_MS) ??
          DEFAULT_SHUTDOWN_DRAIN_MS,
      );

    default: {
      // Exhaustiveness: a new variant in `ControlRequest` fails to compile here.
      const exhaustive: never = request;
      void exhaustive;
      throw new ControlError('unsupported', 'that operation is not supported by this daemon');
    }
  }
}

// ── validation ─────────────────────────────────────────────────────────────────

/**
 * C0/C1 control characters (plus DEL). They have no place in a name, id, or path crossing the
 * control API, and rejecting them stops an authenticated peer (or a compromised GUI) from persisting
 * an ANSI escape sequence into `global.json`/`device.json` and having it propagate to every device,
 * where a plain `lowscramble status` would paint it onto the operator's terminal (CWE-150). NUL is
 * inside this range, so this supersedes the old NUL-only check. The CLI additionally strips control
 * bytes on the way out, covering strings the daemon itself produces from filenames (conflict paths).
 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

function str(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ControlError('bad_request', `${field} must be a non-empty string`);
  }
  if (value.length > max) {
    throw new ControlError('bad_request', `${field} is too long (max ${String(max)} characters)`);
  }
  if (CONTROL_CHARS.test(value)) {
    throw new ControlError('bad_request', `${field} must not contain control characters`);
  }
  return value;
}

function optStr(value: unknown, field: string, max: number): string | undefined {
  return value === undefined ? undefined : str(value, field, max);
}

/**
 * A value that must never appear in an error message, a log line, or a response. Validated by
 * shape only — the value itself is never interpolated anywhere.
 */
function secret(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ControlError('bad_request', `${field} must be a non-empty string`);
  }
  if (value.length > MAX_PASSPHRASE_CHARS) {
    throw new ControlError('bad_request', `${field} is too long`);
  }
  return value;
}

function bool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ControlError('bad_request', `${field} must be a boolean`);
  }
  return value;
}

function optBool(value: unknown, field: string): boolean | undefined {
  return value === undefined ? undefined : bool(value, field);
}

function optInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ControlError('bad_request', `${field} must be a number`);
  }
  const int = Math.floor(value);
  if (int < min || int > max) {
    throw new ControlError('bad_request', `${field} must be between ${String(min)} and ${String(max)}`);
  }
  return int;
}

const QUOTA_CHOICES: readonly QuotaChoice[] = ['wait', 'today-only', 'daily', 'dismiss'];

/**
 * Shape-check only. Whether this *particular* pair may take this choice is the daemon's call, not
 * the wire format's — see `DaemonPorts.decideQuotaPlan`.
 */
function quotaChoice(value: unknown): QuotaChoice {
  if (typeof value !== 'string' || !QUOTA_CHOICES.includes(value as QuotaChoice)) {
    throw new ControlError('bad_request', `choice must be one of: ${QUOTA_CHOICES.join(', ')}`);
  }
  return value as QuotaChoice;
}

function optMode(value: unknown, field: string): VaultMode | undefined {
  if (value === undefined) return undefined;
  if (value !== 'sync' && value !== 'backup') {
    throw new ControlError('bad_request', `${field} must be "sync" or "backup"`);
  }
  return value;
}

function mode(value: unknown, field: string): VaultMode {
  const parsed = optMode(value, field);
  if (parsed === undefined) throw new ControlError('bad_request', `${field} is required`);
  return parsed;
}

function optExcludes(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new ControlError('bad_request', `${field} must be an array of strings`);
  if (value.length > MAX_EXCLUDES) {
    throw new ControlError('bad_request', `${field} may hold at most ${String(MAX_EXCLUDES)} patterns`);
  }
  return value.map((entry, index) => str(entry, `${field}[${String(index)}]`, MAX_EXCLUDE_CHARS));
}

/**
 * The `include` list of a restore: absolute paths, bounded in both count and length.
 *
 * Bounded in count because each one becomes an `--include` on a command line, and an unbounded list
 * from the wire is an unbounded argv. The paths themselves are only *shape*-checked here — the
 * translation into restic's own `/C/...` snapshot form, and the refusal of anything that is not a
 * path at all, is `snapshotPathFor`'s job in core, which is where the one definition of that rule
 * lives.
 */
/**
 * An absolute filesystem path on the DAEMON's machine.
 *
 * Checked here as well as in `Daemon.restoreFromBackup`, and it is not belt-and-braces: the daemon
 * calls `resolve()` on this value, which silently anchors a relative path to whatever directory the
 * daemon started in. Under the systemd unit that is the checked-out source tree, so a `target` of
 * `recovered` — an easy typo, and the GUI's field is free text — would restore a whole-machine
 * snapshot into the repository. Refusing at the wire is the only place the caller is told which of
 * the two things they meant.
 *
 * Both separator styles are accepted because the daemon may be on either OS (`/srv/x`, `C:\x`,
 * `C:/x`, a UNC path); which of those is actually *usable* is the daemon's own further check.
 */
function absolutePath(value: unknown, field: string): string {
  const raw = str(value, field, MAX_PATH_CHARS).trim();
  const isAbsolute = raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\');
  if (!isAbsolute) {
    throw new ControlError(
      'bad_request',
      `${field} must be an absolute path on the machine running the daemon, got ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

function optRestorePaths(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new ControlError('bad_request', `${field} must be an array of strings`);
  if (value.length > MAX_RESTORE_INCLUDES) {
    throw new ControlError(
      'bad_request',
      `${field} may hold at most ${String(MAX_RESTORE_INCLUDES)} paths`,
    );
  }
  return value.map((entry, index) => str(entry, `${field}[${String(index)}]`, MAX_PATH_CHARS));
}

function obj(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ControlError('bad_request', `${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optCrypt(value: unknown, field: string): Partial<CryptOptions> | undefined {
  if (value === undefined) return undefined;
  const raw = obj(value, field);
  const filename = raw['filenameEncryption'];
  if (filename !== undefined && filename !== 'standard' && filename !== 'obfuscate' && filename !== 'off') {
    throw new ControlError('bad_request', `${field}.filenameEncryption must be standard|obfuscate|off`);
  }
  const directory = optBool(raw['directoryNameEncryption'], `${field}.directoryNameEncryption`);
  return {
    ...(filename !== undefined ? { filenameEncryption: filename } : {}),
    ...(directory !== undefined ? { directoryNameEncryption: directory } : {}),
  };
}

function vaultCreateInput(value: unknown): VaultCreateInput {
  const raw = obj(value, 'input');
  const crypt = optCrypt(raw['crypt'], 'input.crypt');
  const remotePath = optStr(raw['scrambleRemotePath'], 'input.scrambleRemotePath', MAX_PATH_CHARS);
  // ADR-0014: the passphrase is required exactly when the caller opted into our own crypt layer.
  // Omitting `encryption` means the default (`scramble`) and therefore no passphrase — validating
  // one unconditionally here would make a plain vault impossible to create over the control API.
  const encryption = optVaultEncryption(raw['encryption'], 'input.encryption');
  // Required when opting in; otherwise validated only if present, and then passed through so
  // `VaultManager` can REFUSE it. Dropping it here would silently turn "protect this with my
  // passphrase" into "store it unprotected" — the exact confusion ADR-0014 exists to prevent.
  const passphrase =
    encryption === 'passphrase' || raw['passphrase'] !== undefined
      ? secret(raw['passphrase'], 'input.passphrase')
      : undefined;
  return {
    name: str(raw['name'], 'input.name', MAX_NAME_CHARS),
    ...(remotePath !== undefined ? { scrambleRemotePath: remotePath } : {}),
    defaultMode: mode(raw['defaultMode'], 'input.defaultMode'),
    ...(encryption !== undefined ? { encryption } : {}),
    ...(crypt !== undefined ? { crypt } : {}),
    ...(passphrase !== undefined ? { passphrase } : {}),
  };
}

function optVaultEncryption(value: unknown, field: string): 'scramble' | 'passphrase' | undefined {
  if (value === undefined) return undefined;
  if (value !== 'scramble' && value !== 'passphrase') {
    throw new ControlError('bad_request', `${field} must be "scramble" or "passphrase"`);
  }
  return value;
}

function vaultPatch(value: unknown): VaultPatch {
  const raw = obj(value, 'patch');
  const name = optStr(raw['name'], 'patch.name', MAX_NAME_CHARS);
  const defaultMode = optMode(raw['defaultMode'], 'patch.defaultMode');
  const interval = optInt(raw['scheduleIntervalSeconds'], 'patch.scheduleIntervalSeconds', 0, MAX_INTERVAL_SECONDS);
  return {
    ...(name !== undefined ? { name } : {}),
    ...(defaultMode !== undefined ? { defaultMode } : {}),
    ...(interval !== undefined ? { scheduleIntervalSeconds: interval } : {}),
  };
}

function folderAddInput(value: unknown): FolderAddInput {
  const raw = obj(value, 'input');
  const remoteSubpath = optStr(raw['remoteSubpath'], 'input.remoteSubpath', MAX_PATH_CHARS);
  const folderMode = optMode(raw['mode'], 'input.mode');
  const excludes = optExcludes(raw['excludes'], 'input.excludes');
  const priority = optPriority(raw['uploadPriority'], 'input.uploadPriority');
  return {
    vaultId: str(raw['vaultId'], 'input.vaultId', MAX_ID_CHARS),
    localPath: str(raw['localPath'], 'input.localPath', MAX_PATH_CHARS),
    ...(remoteSubpath !== undefined ? { remoteSubpath } : {}),
    ...(folderMode !== undefined ? { mode: folderMode } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(priority !== undefined ? { uploadPriority: priority } : {}),
  };
}

function folderPatch(value: unknown): FolderPatch {
  const raw = obj(value, 'patch');
  const folderMode = optMode(raw['mode'], 'patch.mode');
  const enabled = optBool(raw['enabled'], 'patch.enabled');
  const excludes = optExcludes(raw['excludes'], 'patch.excludes');
  const remoteSubpath = optStr(raw['remoteSubpath'], 'patch.remoteSubpath', MAX_PATH_CHARS);
  const priority = optPriority(raw['uploadPriority'], 'patch.uploadPriority');
  return {
    ...(folderMode !== undefined ? { mode: folderMode } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(remoteSubpath !== undefined ? { remoteSubpath } : {}),
    ...(priority !== undefined ? { uploadPriority: priority } : {}),
  };
}

function directTargetCreateInput(value: unknown): DirectTargetCreateInput {
  const raw = obj(value, 'input');
  const port = optInt(raw['port'], 'input.port', 1, 65535);
  const knownHostsFile = optStr(raw['knownHostsFile'], 'input.knownHostsFile', MAX_PATH_CHARS);
  const remoteBasePath = optStr(raw['defaultRemoteBasePath'], 'input.defaultRemoteBasePath', MAX_PATH_CHARS);
  const transfers = optInt(raw['transfers'], 'input.transfers', 1, 32);
  const localMirrorUnc = optStr(raw['localMirrorUnc'], 'input.localMirrorUnc', MAX_PATH_CHARS);
  return {
    displayName: str(raw['displayName'], 'input.displayName', MAX_NAME_CHARS),
    host: str(raw['host'], 'input.host', MAX_NAME_CHARS),
    sshUser: str(raw['sshUser'], 'input.sshUser', MAX_NAME_CHARS),
    ...(port !== undefined ? { port } : {}),
    sshKeyPath: str(raw['sshKeyPath'], 'input.sshKeyPath', MAX_PATH_CHARS),
    ...(knownHostsFile !== undefined ? { knownHostsFile } : {}),
    ...(remoteBasePath !== undefined ? { defaultRemoteBasePath: remoteBasePath } : {}),
    ...(transfers !== undefined ? { transfers } : {}),
    ...(localMirrorUnc !== undefined ? { localMirrorUnc } : {}),
  };
}

function directTargetPatch(value: unknown): DirectTargetPatch {
  const raw = obj(value, 'patch');
  const displayName = optStr(raw['displayName'], 'patch.displayName', MAX_NAME_CHARS);
  const host = optStr(raw['host'], 'patch.host', MAX_NAME_CHARS);
  const sshUser = optStr(raw['sshUser'], 'patch.sshUser', MAX_NAME_CHARS);
  // `null` clears the field back to its default; only validate a real port number.
  const port = raw['port'] === null ? null : optInt(raw['port'], 'patch.port', 1, 65535);
  const sshKeyPath = optStr(raw['sshKeyPath'], 'patch.sshKeyPath', MAX_PATH_CHARS);
  const knownHostsFile =
    raw['knownHostsFile'] === null
      ? null
      : optStr(raw['knownHostsFile'], 'patch.knownHostsFile', MAX_PATH_CHARS);
  const remoteBasePath = optStr(raw['defaultRemoteBasePath'], 'patch.defaultRemoteBasePath', MAX_PATH_CHARS);
  const transfers = raw['transfers'] === null ? null : optInt(raw['transfers'], 'patch.transfers', 1, 32);
  const localMirrorUnc =
    raw['localMirrorUnc'] === null ? null : optStr(raw['localMirrorUnc'], 'patch.localMirrorUnc', MAX_PATH_CHARS);
  return {
    ...(displayName !== undefined ? { displayName } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(sshUser !== undefined ? { sshUser } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(sshKeyPath !== undefined ? { sshKeyPath } : {}),
    ...(knownHostsFile !== undefined ? { knownHostsFile } : {}),
    ...(remoteBasePath !== undefined ? { defaultRemoteBasePath: remoteBasePath } : {}),
    ...(transfers !== undefined ? { transfers } : {}),
    ...(localMirrorUnc !== undefined ? { localMirrorUnc } : {}),
  };
}

function directFolderAddInput(value: unknown): DirectFolderAddInput {
  const raw = obj(value, 'input');
  const remoteSubpath = optStr(raw['remoteSubpath'], 'input.remoteSubpath', MAX_PATH_CHARS);
  const folderMode = optMode(raw['mode'], 'input.mode');
  const excludes = optExcludes(raw['excludes'], 'input.excludes');
  const enabled = optBool(raw['enabled'], 'input.enabled');
  return {
    targetId: str(raw['targetId'], 'input.targetId', MAX_ID_CHARS),
    localPath: str(raw['localPath'], 'input.localPath', MAX_PATH_CHARS),
    ...(remoteSubpath !== undefined ? { remoteSubpath } : {}),
    ...(folderMode !== undefined ? { mode: folderMode } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  };
}

function directFolderPatch(value: unknown): DirectFolderPatch {
  const raw = obj(value, 'patch');
  const enabled = optBool(raw['enabled'], 'patch.enabled');
  const excludes = optExcludes(raw['excludes'], 'patch.excludes');
  const remoteSubpath = optStr(raw['remoteSubpath'], 'patch.remoteSubpath', MAX_PATH_CHARS);
  const folderMode = optMode(raw['mode'], 'patch.mode');
  // Shape-checked here (an object or null); its CONTENT is validated strictly by core's
  // `validateDirectPairEvents` inside `DirectTargetManager.updateFolder` — one validator, so the
  // control API and a hand-edited device.json can never disagree about what is allowed.
  const events =
    raw['events'] === null
      ? null
      : raw['events'] !== undefined
        ? (obj(raw['events'], 'patch.events') as DirectFolderPatch['events'])
        : undefined;
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(remoteSubpath !== undefined ? { remoteSubpath } : {}),
    ...(folderMode !== undefined ? { mode: folderMode } : {}),
    ...(events !== undefined ? { events } : {}),
  };
}

// ── machine backups ────────────────────────────────────────────────────────────

function machineBackupCreateInput(value: unknown): MachineBackupCreateInput {
  const raw = obj(value, 'input');
  const repoPath = optStr(raw['repoPath'], 'input.repoPath', MAX_PATH_CHARS);
  const excludes = optExcludes(raw['excludes'], 'input.excludes');
  const enabled = optBool(raw['enabled'], 'input.enabled');
  // Floors, not zero: `reserveBytes: 0` is what an empty form posts, and it silently deletes the
  // 2 GB hard stop that keeps a whole-machine seed out of the non-retryable quota 403. Refused
  // rather than clamped, like every other bound in this file.
  const dailyBudgetBytes = optInt(
    raw['dailyBudgetBytes'],
    'input.dailyBudgetBytes',
    MIN_DAILY_BUDGET_BYTES,
    MAX_BACKUP_BYTES,
  );
  const reserveBytes = optInt(raw['reserveBytes'], 'input.reserveBytes', MIN_RESERVE_BYTES, MAX_BACKUP_BYTES);
  // The burst window starts at 0 — a client switches the burst off by writing 0, and a floor of 1
  // would turn that off-switch into a bad_request. Same refuse-never-clamp discipline as above.
  const burstWindowMinutes = optInt(
    raw['burstWindowMinutes'],
    'input.burstWindowMinutes',
    0,
    MAX_BURST_WINDOW_MINUTES,
  );
  // The burst floor matches the normal reserve floor: it is the last thing between the burst and
  // the non-retryable quota 403, so it may never be zeroed to "make room".
  const burstReserveBytes = optInt(
    raw['burstReserveBytes'],
    'input.burstReserveBytes',
    MIN_RESERVE_BYTES,
    MAX_BACKUP_BYTES,
  );
  const retention = optRetention(raw['retention'], 'input.retention');
  const executor = optExecutor(raw['executor'], 'input.executor');
  return {
    displayName: str(raw['displayName'], 'input.displayName', MAX_NAME_CHARS),
    os: machineOs(raw['os'], 'input.os'),
    ...(repoPath !== undefined ? { repoPath } : {}),
    sourcePaths: sourcePaths(raw['sourcePaths'], 'input.sourcePaths'),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(dailyBudgetBytes !== undefined ? { dailyBudgetBytes } : {}),
    ...(reserveBytes !== undefined ? { reserveBytes } : {}),
    ...(burstWindowMinutes !== undefined ? { burstWindowMinutes } : {}),
    ...(burstReserveBytes !== undefined ? { burstReserveBytes } : {}),
    ...(retention !== undefined ? { retention } : {}),
    ...(executor !== undefined ? { executor } : {}),
  };
}

function machineBackupPatch(value: unknown): MachineBackupPatch {
  const raw = obj(value, 'patch');
  const displayName = optStr(raw['displayName'], 'patch.displayName', MAX_NAME_CHARS);
  const paths = raw['sourcePaths'] === undefined ? undefined : sourcePaths(raw['sourcePaths'], 'patch.sourcePaths');
  const excludes = optExcludes(raw['excludes'], 'patch.excludes');
  const enabled = optBool(raw['enabled'], 'patch.enabled');
  // Same floors as on create — an edit is the likelier way to zero the reserve by accident.
  const dailyBudgetBytes = optInt(
    raw['dailyBudgetBytes'],
    'patch.dailyBudgetBytes',
    MIN_DAILY_BUDGET_BYTES,
    MAX_BACKUP_BYTES,
  );
  const reserveBytes = optInt(raw['reserveBytes'], 'patch.reserveBytes', MIN_RESERVE_BYTES, MAX_BACKUP_BYTES);
  const burstWindowMinutes = optInt(
    raw['burstWindowMinutes'],
    'patch.burstWindowMinutes',
    0,
    MAX_BURST_WINDOW_MINUTES,
  );
  const burstReserveBytes = optInt(
    raw['burstReserveBytes'],
    'patch.burstReserveBytes',
    MIN_RESERVE_BYTES,
    MAX_BACKUP_BYTES,
  );
  const retention = optRetention(raw['retention'], 'patch.retention');
  const executor = optExecutor(raw['executor'], 'patch.executor');
  return {
    ...(displayName !== undefined ? { displayName } : {}),
    ...(paths !== undefined ? { sourcePaths: paths } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(dailyBudgetBytes !== undefined ? { dailyBudgetBytes } : {}),
    ...(reserveBytes !== undefined ? { reserveBytes } : {}),
    ...(burstWindowMinutes !== undefined ? { burstWindowMinutes } : {}),
    ...(burstReserveBytes !== undefined ? { burstReserveBytes } : {}),
    ...(retention !== undefined ? { retention } : {}),
    ...(executor !== undefined ? { executor } : {}),
  };
}

const PROOF_TIERS: readonly ProofTier[] = ['readable', 'restored', 'booted', 'drilled'];
const PROOF_REPORT_FIELDS = new Set(['tier', 'ok', 'snapshotId', 'message', 'reporter']);
const MAX_PROOF_MESSAGE_INPUT_CHARS = 2_000;

/**
 * A restore-test report. Field by field from an allowlist, and an unknown field is REFUSED by name:
 * dropping it silently would tell the reporter `ok` for something that was never recorded (the same
 * trap `settings.set` once had). Deliberately has no `at`: the daemon stamps the time, so a reporter
 * cannot backdate a result to look fresh. Length caps here are only a bound on what is read; the
 * core flattens control characters and caps what is stored.
 */
function restoreProofReport(value: unknown): RestoreProofReport {
  const raw = obj(value, 'proof');
  for (const key of Object.keys(raw)) {
    if (!PROOF_REPORT_FIELDS.has(key)) throw new ControlError('bad_request', `proof.${key} is not a known field`);
  }
  const tier = raw['tier'];
  if (typeof tier !== 'string' || !PROOF_TIERS.includes(tier as ProofTier)) {
    throw new ControlError('bad_request', `proof.tier must be one of ${PROOF_TIERS.join('|')}`);
  }
  const ok = bool(raw['ok'], 'proof.ok');
  if (typeof raw['message'] !== 'string' || raw['message'].trim().length === 0) {
    throw new ControlError('bad_request', 'proof.message must be a non-empty string');
  }
  if (raw['message'].length > MAX_PROOF_MESSAGE_INPUT_CHARS) {
    throw new ControlError('bad_request', 'proof.message is too long');
  }
  const snapshotId = optStr(raw['snapshotId'], 'proof.snapshotId', 64);
  if (ok && snapshotId === undefined) {
    throw new ControlError('bad_request', 'a passing proof must name the restore point it tested (proof.snapshotId)');
  }
  const reporter = optStr(raw['reporter'], 'proof.reporter', 200);
  return {
    tier: tier as ProofTier,
    ok,
    message: raw['message'],
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    ...(reporter !== undefined ? { reporter } : {}),
  };
}

function machineOs(value: unknown, field: string): MachineOs {
  if (value !== 'windows' && value !== 'linux' && value !== 'macos' && value !== 'other') {
    throw new ControlError('bad_request', `${field} must be windows|linux|macos|other`);
  }
  return value;
}

function sourcePaths(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ControlError('bad_request', `${field} must be a non-empty array of absolute paths`);
  }
  if (value.length > MAX_SOURCE_PATHS) {
    throw new ControlError('bad_request', `${field} may hold at most ${String(MAX_SOURCE_PATHS)} paths`);
  }
  return value.map((entry, index) => str(entry, `${field}[${String(index)}]`, MAX_PATH_CHARS));
}

function optRetention(value: unknown, field: string): BackupRetention | undefined {
  if (value === undefined) return undefined;
  const raw = obj(value, field);
  const keepDaily = optInt(raw['keepDaily'], `${field}.keepDaily`, 0, MAX_RETENTION_COUNT);
  const keepWeekly = optInt(raw['keepWeekly'], `${field}.keepWeekly`, 0, MAX_RETENTION_COUNT);
  if (keepDaily === undefined || keepWeekly === undefined) {
    throw new ControlError('bad_request', `${field} needs both keepDaily and keepWeekly`);
  }
  // Refused here as well as in core: a policy that keeps nothing deletes every restore point the
  // machine has on the next retention run, and "0/0" is exactly what an empty form posts.
  if (keepDaily + keepWeekly < 1) {
    throw new ControlError('bad_request', `${field} must keep at least one snapshot`);
  }
  return { keepDaily, keepWeekly };
}

function optExecutor(value: unknown, field: string): MachineBackupExecutor | undefined {
  if (value === undefined) return undefined;
  const raw = obj(value, field);
  if (raw['kind'] === 'self') return { kind: 'self' };
  if (raw['kind'] !== 'mounted') {
    throw new ControlError('bad_request', `${field}.kind must be self|mounted`);
  }
  return {
    kind: 'mounted',
    snapshotHost: str(raw['snapshotHost'], `${field}.snapshotHost`, MAX_NAME_CHARS),
    mountPath: str(raw['mountPath'], `${field}.mountPath`, MAX_PATH_CHARS),
  };
}

function optPriority(value: unknown, field: string): UploadPriority | undefined {
  if (value === undefined) return undefined;
  if (value !== 'first' && value !== 'normal' && value !== 'last') {
    throw new ControlError('bad_request', `${field} must be "first", "normal" or "last"`);
  }
  return value;
}

/**
 * Every field `settings.set` will persist. Anything else in the patch is REFUSED by name.
 *
 * This function rebuilds the patch field by field, so a field missing from this list is silently
 * discarded — `{patch: {resticPath: "…"}}` answered `ok` and wrote nothing, verified live. An
 * accepted-but-ignored write is worse than a rejected one: the caller cannot tell it apart from a
 * successful one, and the setting it was trying to fix stays broken with no error to look up. The
 * `satisfies` clause makes the list unable to name a field the contract does not have; the
 * exhaustive destructure in `Daemon.patchSettings` covers the other direction.
 */
const SETTINGS_PATCH_FIELDS = [
  'deviceName',
  'bandwidthKiBps',
  'autoSyncEnabled',
  'launchAtLogin',
  'quotaCeilingFraction',
  'rclonePath',
  'scrambleCliPath',
  'resticPath',
] as const satisfies readonly (keyof DeviceSettingsPatch)[];

function settingsPatch(value: unknown): DeviceSettingsPatch {
  const raw = obj(value, 'patch');
  const unknown = Object.keys(raw).filter(
    (key) => !(SETTINGS_PATCH_FIELDS as readonly string[]).includes(key),
  );
  if (unknown.length > 0) {
    // Named, not just counted: the whole point is that the caller learns *which* field did not
    // land. Keys are attacker-shaped, so they go through the same control-character check as any
    // other string that reaches a message (CWE-150) and are capped in number.
    const listed = unknown
      .slice(0, 8)
      .map((key) => JSON.stringify(str(key, 'patch key', MAX_NAME_CHARS)))
      .join(', ');
    throw new ControlError(
      'bad_request',
      `patch has ${String(unknown.length)} field(s) this daemon cannot set: ${listed}. ` +
        `Settable: ${SETTINGS_PATCH_FIELDS.join(', ')}.`,
    );
  }
  const deviceName = optStr(raw['deviceName'], 'patch.deviceName', MAX_NAME_CHARS);
  const autoSyncEnabled = optBool(raw['autoSyncEnabled'], 'patch.autoSyncEnabled');
  const launchAtLogin = optBool(raw['launchAtLogin'], 'patch.launchAtLogin');
  // `null` is meaningful here — "clear the limit" — and must survive validation as itself.
  const rawBandwidth = raw['bandwidthKiBps'];
  const bandwidth =
    rawBandwidth === null ? null : optInt(rawBandwidth, 'patch.bandwidthKiBps', 0, MAX_BANDWIDTH_KIBPS);
  const ceiling = optCeilingFraction(raw['quotaCeilingFraction']);
  const rclonePath = optBinaryPath(raw['rclonePath'], 'patch.rclonePath');
  const scrambleCliPath = optBinaryPath(raw['scrambleCliPath'], 'patch.scrambleCliPath');
  const resticPath = optBinaryPath(raw['resticPath'], 'patch.resticPath');
  return {
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(bandwidth !== undefined ? { bandwidthKiBps: bandwidth } : {}),
    ...(autoSyncEnabled !== undefined ? { autoSyncEnabled } : {}),
    ...(launchAtLogin !== undefined ? { launchAtLogin } : {}),
    ...(ceiling !== undefined ? { quotaCeilingFraction: ceiling } : {}),
    ...(rclonePath !== undefined ? { rclonePath } : {}),
    ...(scrambleCliPath !== undefined ? { scrambleCliPath } : {}),
    ...(resticPath !== undefined ? { resticPath } : {}),
  };
}

/**
 * An absolute path to an external binary, or `null` for "resolve it via `PATH`".
 *
 * `''` normalises to `null` so a GUI clearing a text field and a CLI saying `none` mean the same
 * stored state. Normalised through core's own `normaliseLocalPath` — the exact function the
 * settings loader applies to these three fields (`absolutePathOrDrop`) — so a `settings.get`
 * straight after a `settings.set` reads back the same string, and a relative path is refused here
 * instead of being resolved against whatever directory the daemon happens to have started in.
 *
 * Deliberately NOT checked for existence: the daemon must stay settable while the binary is being
 * installed, and a path that is wrong surfaces as a named spawn failure on first use.
 */
function optBinaryPath(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const text = str(value, field, MAX_PATH_CHARS);
  if (text.trim().length === 0) return null;
  try {
    return normaliseLocalPath(text, field);
  } catch {
    throw new ControlError(
      'bad_request',
      `${field} must be an absolute path to the binary, or null to resolve it via PATH`,
    );
  }
}

/**
 * The "size of a day" slider, as a fraction of the account's cap.
 *
 * Rejected rather than clamped at the wire, so a client sending `0` or `1.5` learns it was wrong
 * instead of silently getting something else. (The daemon clamps *again* on read — a hand-edited
 * `device.json` never goes through here, and a `0` there would make every run refuse itself.)
 */
function optCeilingFraction(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.05 || value > 1) {
    throw new ControlError(
      'bad_request',
      'patch.quotaCeilingFraction must be a number between 0.05 and 1',
    );
  }
  return value;
}

// ── back-pressure ──────────────────────────────────────────────────────────────

interface TokenBucketOptions {
  capacity: number;
  refillPerSecond: number;
  now: () => number;
}

/** Classic token bucket: `capacity` burst, `refillPerSecond` sustained. */
export class TokenBucket {
  readonly #capacity: number;
  readonly #refillPerSecond: number;
  readonly #now: () => number;
  #tokens: number;
  #lastRefill: number;

  constructor(options: TokenBucketOptions) {
    this.#capacity = Math.max(1, options.capacity);
    this.#refillPerSecond = Math.max(0.001, options.refillPerSecond);
    this.#now = options.now;
    this.#tokens = this.#capacity;
    this.#lastRefill = this.#now();
  }

  take(cost = 1): boolean {
    const now = this.#now();
    const elapsed = Math.max(0, now - this.#lastRefill);
    this.#lastRefill = now;
    this.#tokens = Math.min(this.#capacity, this.#tokens + (elapsed / 1_000) * this.#refillPerSecond);
    if (this.#tokens < cost) return false;
    this.#tokens -= cost;
    return true;
  }
}

/**
 * Runs tasks strictly one after another with a bounded backlog.
 *
 * The bound is the point: without it, a client that fires a thousand `vault.create`s simply queues
 * a thousand settings writes and the daemon appears hung. Over the limit, callers are told `busy`
 * immediately — a fast, honest failure.
 */
export class Serialiser {
  readonly #maxDepth: number;
  #tail: Promise<unknown> = Promise.resolve();
  #depth = 0;

  constructor(maxDepth: number) {
    this.#maxDepth = maxDepth;
  }

  get depth(): number {
    return this.#depth;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#depth >= this.#maxDepth) {
      throw new ControlError('busy', 'too many pending changes — retry in a moment');
    }
    this.#depth += 1;
    // `.then(task, task)` on purpose: a previous task's failure must not stall the queue.
    const result = this.#tail.then(task, task);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await result;
    } finally {
      this.#depth -= 1;
    }
  }
}
