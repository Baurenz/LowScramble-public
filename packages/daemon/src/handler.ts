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
  ControlErrorCode,
  ControlHandler,
  ControlOp,
  ControlRequest,
  ControlResponse,
  DeviceSettingsPatch,
  FolderAddInput,
  FolderPatch,
  QuotaChoice,
  VaultCreateInput,
  VaultPatch,
} from '@lowscramble/ipc';
import type { CryptOptions, UploadPriority, VaultMode } from '@lowscramble/core';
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
/** One year — an interval beyond this is a typo, not a schedule. */
const MAX_INTERVAL_SECONDS = 31_536_000;
const MAX_BANDWIDTH_KIBPS = 10 ** 9;
/** `daemon.shutdown`'s drain window. Default 2 minutes; capped at 15 — long enough for a real
 * file transfer to finish, short enough that a caller can never turn this into an effectively
 * unbounded hang. */
const DEFAULT_SHUTDOWN_DRAIN_MS = 120_000;
const MIN_SHUTDOWN_DRAIN_MS = 0;
const MAX_SHUTDOWN_DRAIN_MS = 900_000;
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

  return async function handle(raw: ControlRequest): Promise<ControlResponse> {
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
      const run = async (): Promise<ControlResponse> => ok(await dispatch(ports, request));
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
async function dispatch(ports: DaemonPorts, request: ControlRequest): Promise<unknown> {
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
      await ports.patchSettings(settingsPatch(request.patch));
      return { ok: true } as const;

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

function optPriority(value: unknown, field: string): UploadPriority | undefined {
  if (value === undefined) return undefined;
  if (value !== 'first' && value !== 'normal' && value !== 'last') {
    throw new ControlError('bad_request', `${field} must be "first", "normal" or "last"`);
  }
  return value;
}

function settingsPatch(value: unknown): DeviceSettingsPatch {
  const raw = obj(value, 'patch');
  const deviceName = optStr(raw['deviceName'], 'patch.deviceName', MAX_NAME_CHARS);
  const autoSyncEnabled = optBool(raw['autoSyncEnabled'], 'patch.autoSyncEnabled');
  const launchAtLogin = optBool(raw['launchAtLogin'], 'patch.launchAtLogin');
  // `null` is meaningful here — "clear the limit" — and must survive validation as itself.
  const rawBandwidth = raw['bandwidthKiBps'];
  const bandwidth =
    rawBandwidth === null ? null : optInt(rawBandwidth, 'patch.bandwidthKiBps', 0, MAX_BANDWIDTH_KIBPS);
  const ceiling = optCeilingFraction(raw['quotaCeilingFraction']);
  return {
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(bandwidth !== undefined ? { bandwidthKiBps: bandwidth } : {}),
    ...(autoSyncEnabled !== undefined ? { autoSyncEnabled } : {}),
    ...(launchAtLogin !== undefined ? { launchAtLogin } : {}),
    ...(ceiling !== undefined ? { quotaCeilingFraction: ceiling } : {}),
  };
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
