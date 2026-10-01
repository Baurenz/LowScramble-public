import type { CryptOptions, VaultEncryption, VaultMode } from '@lowscramble/core';
// Values: the machine-backup brake floors, imported rather than re-typed so this gate and the
// daemon's can never disagree about what a legal budget/reserve is.
import { MIN_DAILY_BUDGET_BYTES, MIN_RESERVE_BYTES } from '@lowscramble/core';
import type {
  BackupRetention,
  DeviceSettingsPatch,
  DirectFolderAddInput,
  DirectFolderPatch,
  DirectTargetCreateInput,
  DirectTargetPatch,
  FolderPatch,
  MachineBackupCreateInput,
  MachineBackupExecutor,
  MachineBackupPatch,
  MachineOs,
  QuotaChoice,
  VaultPatch,
} from '@lowscramble/ipc';

/**
 * Argument validation for everything arriving from the renderer.
 *
 * The preload bridge already restricts *which* operations exist; this restricts what may be inside
 * them. Nothing reaches a `ControlRequest` without passing through here, because the daemon is a
 * privileged process and the renderer is the only untrusted surface in the app.
 */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

const MAX_STRING = 8192;
/** Ids are daemon-generated UUIDs; accept a conservative superset, reject anything exotic. */
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function str(value: unknown, name: string, max = MAX_STRING): string {
  if (typeof value !== 'string') throw new ValidationError(`${name} must be a string`);
  if (value.length === 0) throw new ValidationError(`${name} must not be empty`);
  if (value.length > max) throw new ValidationError(`${name} is too long`);
  if (value.includes('\u0000')) throw new ValidationError(`${name} must not contain NUL`);
  return value;
}

export function optStr(value: unknown, name: string, max = MAX_STRING): string | undefined {
  if (value === undefined) return undefined;
  return str(value, name, max);
}

export function id(value: unknown, name: string): string {
  const s = str(value, name, 128);
  if (!ID_RE.test(s)) throw new ValidationError(`${name} is not a valid identifier`);
  return s;
}

export function optId(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  return id(value, name);
}

export function bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new ValidationError(`${name} must be a boolean`);
  return value;
}

export function optBool(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  return bool(value, name);
}

export function int(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ValidationError(`${name} must be an integer`);
  }
  if (value < min || value > max) throw new ValidationError(`${name} is out of range`);
  return value;
}

export function optInt(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  return int(value, name, min, max);
}

export function strArray(value: unknown, name: string, maxItems = 512): string[] {
  if (!Array.isArray(value)) throw new ValidationError(`${name} must be an array`);
  if (value.length > maxItems) throw new ValidationError(`${name} has too many entries`);
  return value.map((entry, i) => str(entry, `${name}[${i}]`, 1024));
}

export function optStrArray(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  return strArray(value, name);
}

export function vaultMode(value: unknown, name: string): VaultMode {
  if (value !== 'sync' && value !== 'backup') throw new ValidationError(`${name} must be "sync" or "backup"`);
  return value;
}

export function optVaultMode(value: unknown, name: string): VaultMode | undefined {
  if (value === undefined) return undefined;
  return vaultMode(value, name);
}

/** ADR-0014. Absent means the default (`scramble`); the daemon, not this layer, applies it. */
export function optVaultEncryption(value: unknown, name: string): VaultEncryption | undefined {
  if (value === undefined) return undefined;
  if (value !== 'scramble' && value !== 'passphrase') {
    throw new ValidationError(`${name} must be "scramble" or "passphrase"`);
  }
  return value;
}

export function keepSide(value: unknown, name: string): 'local' | 'remote' {
  if (value !== 'local' && value !== 'remote') throw new ValidationError(`${name} must be "local" or "remote"`);
  return value;
}

export function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * A filesystem path as typed by the user for `fs.list` / `folder.add`. Kept deliberately permissive
 * about *shape* (the daemon owns the real policy — it may live on a different OS entirely) but
 * strict about the things that are never legitimate over an IPC boundary.
 */
export function fsPath(value: unknown, name: string): string {
  const s = str(value, name, 4096);
  if (/[\u0000-\u001f]/.test(s)) throw new ValidationError(`${name} must not contain control characters`);
  return s;
}

export function cryptOptions(value: unknown, name: string): Partial<CryptOptions> | undefined {
  if (value === undefined) return undefined;
  const obj = record(value, name);
  const out: Partial<CryptOptions> = {};
  const fne = obj['filenameEncryption'];
  if (fne !== undefined) {
    if (fne !== 'standard' && fne !== 'obfuscate' && fne !== 'off') {
      throw new ValidationError(`${name}.filenameEncryption is invalid`);
    }
    out.filenameEncryption = fne;
  }
  const dne = obj['directoryNameEncryption'];
  if (dne !== undefined) out.directoryNameEncryption = bool(dne, `${name}.directoryNameEncryption`);
  return out;
}

export function vaultPatch(value: unknown, name: string): VaultPatch {
  const obj = record(value, name);
  const patchName = optStr(obj['name'], `${name}.name`, 256);
  const mode = optVaultMode(obj['defaultMode'], `${name}.defaultMode`);
  const interval = optInt(obj['scheduleIntervalSeconds'], `${name}.scheduleIntervalSeconds`, 0, 86_400 * 30);
  return {
    ...(patchName !== undefined ? { name: patchName } : {}),
    ...(mode !== undefined ? { defaultMode: mode } : {}),
    ...(interval !== undefined ? { scheduleIntervalSeconds: interval } : {}),
  };
}

export function folderPatch(value: unknown, name: string): FolderPatch {
  const obj = record(value, name);
  const mode = optVaultMode(obj['mode'], `${name}.mode`);
  const enabled = optBool(obj['enabled'], `${name}.enabled`);
  const excludes = optStrArray(obj['excludes'], `${name}.excludes`);
  const remoteSubpath = obj['remoteSubpath'] === undefined ? undefined : fsPath(obj['remoteSubpath'], `${name}.remoteSubpath`);
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(remoteSubpath !== undefined ? { remoteSubpath } : {}),
  };
}

// ── direct sync targets ──────────────────────────────────────────────────────

export function directTargetCreateInput(value: unknown, name: string): DirectTargetCreateInput {
  const obj = record(value, name);
  const port = optInt(obj['port'], `${name}.port`, 1, 65535);
  const knownHostsFile =
    obj['knownHostsFile'] === undefined ? undefined : fsPath(obj['knownHostsFile'], `${name}.knownHostsFile`);
  const basePath =
    obj['defaultRemoteBasePath'] === undefined
      ? undefined
      : fsPath(obj['defaultRemoteBasePath'], `${name}.defaultRemoteBasePath`);
  const localMirrorUnc = optStr(obj['localMirrorUnc'], `${name}.localMirrorUnc`, 512);
  return {
    displayName: str(obj['displayName'], `${name}.displayName`, 128),
    host: str(obj['host'], `${name}.host`, 256),
    sshUser: str(obj['sshUser'], `${name}.sshUser`, 128),
    ...(port !== undefined ? { port } : {}),
    sshKeyPath: fsPath(obj['sshKeyPath'], `${name}.sshKeyPath`),
    ...(knownHostsFile !== undefined ? { knownHostsFile } : {}),
    ...(basePath !== undefined ? { defaultRemoteBasePath: basePath } : {}),
    ...(localMirrorUnc !== undefined ? { localMirrorUnc } : {}),
  };
}

export function directTargetPatch(value: unknown, name: string): DirectTargetPatch {
  const obj = record(value, name);
  const displayName = optStr(obj['displayName'], `${name}.displayName`, 128);
  const host = optStr(obj['host'], `${name}.host`, 256);
  const sshUser = optStr(obj['sshUser'], `${name}.sshUser`, 128);
  // `null` clears back to the default; only a real value is range-checked.
  const port = obj['port'] === null ? null : optInt(obj['port'], `${name}.port`, 1, 65535);
  const sshKeyPath = obj['sshKeyPath'] === undefined ? undefined : fsPath(obj['sshKeyPath'], `${name}.sshKeyPath`);
  const knownHostsFile =
    obj['knownHostsFile'] === null
      ? null
      : obj['knownHostsFile'] === undefined
        ? undefined
        : fsPath(obj['knownHostsFile'], `${name}.knownHostsFile`);
  const basePath =
    obj['defaultRemoteBasePath'] === undefined
      ? undefined
      : fsPath(obj['defaultRemoteBasePath'], `${name}.defaultRemoteBasePath`);
  const localMirrorUnc =
    obj['localMirrorUnc'] === null
      ? null
      : obj['localMirrorUnc'] === undefined
        ? undefined
        : optStr(obj['localMirrorUnc'], `${name}.localMirrorUnc`, 512);
  return {
    ...(displayName !== undefined ? { displayName } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(sshUser !== undefined ? { sshUser } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(sshKeyPath !== undefined ? { sshKeyPath } : {}),
    ...(knownHostsFile !== undefined ? { knownHostsFile } : {}),
    ...(basePath !== undefined ? { defaultRemoteBasePath: basePath } : {}),
    ...(localMirrorUnc !== undefined ? { localMirrorUnc } : {}),
  };
}

export function directFolderAddInput(value: unknown, name: string): DirectFolderAddInput {
  const obj = record(value, name);
  const remoteSubpath =
    obj['remoteSubpath'] === undefined ? undefined : fsPath(obj['remoteSubpath'], `${name}.remoteSubpath`);
  const mode = optVaultMode(obj['mode'], `${name}.mode`);
  const excludes = optStrArray(obj['excludes'], `${name}.excludes`);
  const enabled = optBool(obj['enabled'], `${name}.enabled`);
  return {
    targetId: id(obj['targetId'], `${name}.targetId`),
    localPath: fsPath(obj['localPath'], `${name}.localPath`),
    ...(remoteSubpath !== undefined ? { remoteSubpath } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  };
}

export function directFolderPatch(value: unknown, name: string): DirectFolderPatch {
  const obj = record(value, name);
  const enabled = optBool(obj['enabled'], `${name}.enabled`);
  const excludes = optStrArray(obj['excludes'], `${name}.excludes`);
  const remoteSubpath =
    obj['remoteSubpath'] === undefined ? undefined : fsPath(obj['remoteSubpath'], `${name}.remoteSubpath`);
  const mode = optVaultMode(obj['mode'], `${name}.mode`);
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(remoteSubpath !== undefined ? { remoteSubpath } : {}),
    ...(mode !== undefined ? { mode } : {}),
  };
}

// ── machine backups ──────────────────────────────────────────────────────────

/** Mirrors the daemon's own ceilings so an obviously-bad value is refused before it crosses. */
const MAX_SOURCE_PATHS = 64;
const MAX_BACKUP_BYTES = 1024 ** 4;
const MAX_RETENTION_COUNT = 3650;

export function machineOs(value: unknown, name: string): MachineOs {
  if (value !== 'windows' && value !== 'linux' && value !== 'macos' && value !== 'other') {
    throw new ValidationError(`${name} must be "windows", "linux", "macos" or "other"`);
  }
  return value;
}

/**
 * Source paths for a machine backup.
 *
 * Deliberately just `fsPath` per entry, with no "must not be a filesystem root" rule: capturing
 * `C:\` is the entire point of the feature, and the daemon owns the real policy anyway — it may be
 * running on a different OS than the window.
 */
function sourcePaths(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ValidationError(`${name} must be a non-empty array of absolute paths`);
  }
  if (value.length > MAX_SOURCE_PATHS) throw new ValidationError(`${name} has too many entries`);
  return value.map((entry, i) => fsPath(entry, `${name}[${String(i)}]`));
}

function retention(value: unknown, name: string): BackupRetention | undefined {
  if (value === undefined) return undefined;
  const obj = record(value, name);
  return {
    keepDaily: int(obj['keepDaily'], `${name}.keepDaily`, 0, MAX_RETENTION_COUNT),
    keepWeekly: int(obj['keepWeekly'], `${name}.keepWeekly`, 0, MAX_RETENTION_COUNT),
  };
}

/**
 * Who runs restic, and whose name the snapshots carry.
 *
 * `mounted` is the NAS case — homeserver executes, the NAS owns the restore points — so `snapshotHost`
 * is required rather than defaulted: left to restic's own default the snapshots would be filed
 * under the executor, and moving the executor later would orphan the whole chain.
 */
function machineExecutor(value: unknown, name: string): MachineBackupExecutor | undefined {
  if (value === undefined) return undefined;
  const obj = record(value, name);
  if (obj['kind'] === 'self') return { kind: 'self' };
  if (obj['kind'] !== 'mounted') throw new ValidationError(`${name}.kind must be "self" or "mounted"`);
  return {
    kind: 'mounted',
    snapshotHost: str(obj['snapshotHost'], `${name}.snapshotHost`, 200),
    mountPath: fsPath(obj['mountPath'], `${name}.mountPath`),
  };
}

export function machineBackupCreateInput(value: unknown, name: string): MachineBackupCreateInput {
  const obj = record(value, name);
  const repoPath = obj['repoPath'] === undefined ? undefined : fsPath(obj['repoPath'], `${name}.repoPath`);
  const excludes = optStrArray(obj['excludes'], `${name}.excludes`);
  const enabled = optBool(obj['enabled'], `${name}.enabled`);
  // Not 0: a zero reserve deletes the hard stop that keeps a whole-machine seed out of the
  // non-retryable daily-quota 403, and an empty number field posts exactly that.
  const dailyBudgetBytes = optInt(
    obj['dailyBudgetBytes'],
    `${name}.dailyBudgetBytes`,
    MIN_DAILY_BUDGET_BYTES,
    MAX_BACKUP_BYTES,
  );
  const reserveBytes = optInt(obj['reserveBytes'], `${name}.reserveBytes`, MIN_RESERVE_BYTES, MAX_BACKUP_BYTES);
  const keep = retention(obj['retention'], `${name}.retention`);
  const executor = machineExecutor(obj['executor'], `${name}.executor`);
  return {
    displayName: str(obj['displayName'], `${name}.displayName`, 200),
    os: machineOs(obj['os'], `${name}.os`),
    ...(repoPath !== undefined ? { repoPath } : {}),
    sourcePaths: sourcePaths(obj['sourcePaths'], `${name}.sourcePaths`),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(dailyBudgetBytes !== undefined ? { dailyBudgetBytes } : {}),
    ...(reserveBytes !== undefined ? { reserveBytes } : {}),
    ...(keep !== undefined ? { retention: keep } : {}),
    ...(executor !== undefined ? { executor } : {}),
  };
}

/** `os` and `repoPath` are absent by contract — both describe restic's existing repository state. */
export function machineBackupPatch(value: unknown, name: string): MachineBackupPatch {
  const obj = record(value, name);
  const displayName = optStr(obj['displayName'], `${name}.displayName`, 200);
  const paths = obj['sourcePaths'] === undefined ? undefined : sourcePaths(obj['sourcePaths'], `${name}.sourcePaths`);
  const excludes = optStrArray(obj['excludes'], `${name}.excludes`);
  const enabled = optBool(obj['enabled'], `${name}.enabled`);
  const dailyBudgetBytes = optInt(
    obj['dailyBudgetBytes'],
    `${name}.dailyBudgetBytes`,
    MIN_DAILY_BUDGET_BYTES,
    MAX_BACKUP_BYTES,
  );
  const reserveBytes = optInt(obj['reserveBytes'], `${name}.reserveBytes`, MIN_RESERVE_BYTES, MAX_BACKUP_BYTES);
  const keep = retention(obj['retention'], `${name}.retention`);
  const executor = machineExecutor(obj['executor'], `${name}.executor`);
  return {
    ...(displayName !== undefined ? { displayName } : {}),
    ...(paths !== undefined ? { sourcePaths: paths } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(dailyBudgetBytes !== undefined ? { dailyBudgetBytes } : {}),
    ...(reserveBytes !== undefined ? { reserveBytes } : {}),
    ...(keep !== undefined ? { retention: keep } : {}),
    ...(executor !== undefined ? { executor } : {}),
  };
}

/**
 * Every field this gate will forward. Same allowlist, same rule and same reason as the daemon's own
 * `settingsPatch()`: this function rebuilds the patch field by field, so anything missing from the
 * list is dropped in silence and the renderer is told `ok`.
 *
 * That was not hypothetical here. `quotaCeilingFraction` was absent, so the Settings screen's
 * "size of a day" slider — which has sent that field since it was written — saved successfully and
 * changed nothing, the failure never reaching the daemon that would have refused it.
 */
const DEVICE_SETTINGS_FIELDS = [
  'deviceName',
  'bandwidthKiBps',
  'autoSyncEnabled',
  'launchAtLogin',
  'quotaCeilingFraction',
  'rclonePath',
  'scrambleCliPath',
  'resticPath',
] as const satisfies readonly (keyof DeviceSettingsPatch)[];

export function deviceSettingsPatch(value: unknown, name: string): DeviceSettingsPatch {
  const obj = record(value, name);
  const unknown = Object.keys(obj).filter(
    (key) => !(DEVICE_SETTINGS_FIELDS as readonly string[]).includes(key),
  );
  if (unknown.length > 0) {
    throw new ValidationError(
      `${name} has field(s) this app cannot set: ${unknown.slice(0, 8).join(', ')}`,
    );
  }
  const deviceName = optStr(obj['deviceName'], `${name}.deviceName`, 128);
  const autoSyncEnabled = optBool(obj['autoSyncEnabled'], `${name}.autoSyncEnabled`);
  const launchAtLogin = optBool(obj['launchAtLogin'], `${name}.launchAtLogin`);
  const rawBandwidth = obj['bandwidthKiBps'];
  let bandwidthKiBps: number | null | undefined;
  if (rawBandwidth === null) bandwidthKiBps = null;
  else if (rawBandwidth !== undefined) bandwidthKiBps = int(rawBandwidth, `${name}.bandwidthKiBps`, 0, 10_000_000);
  // Range-checked by the daemon, which owns the 0.05–1 rule; shape-checked here so a NaN or a
  // string never becomes a settings write. One definition of the policy, two gates on the type.
  const rawCeiling = obj['quotaCeilingFraction'];
  if (rawCeiling !== undefined && (typeof rawCeiling !== 'number' || !Number.isFinite(rawCeiling))) {
    throw new ValidationError(`${name}.quotaCeilingFraction must be a number`);
  }
  const quotaCeilingFraction: number | undefined = rawCeiling;
  const rclonePath = binaryPath(obj['rclonePath'], `${name}.rclonePath`);
  const scrambleCliPath = binaryPath(obj['scrambleCliPath'], `${name}.scrambleCliPath`);
  const resticPath = binaryPath(obj['resticPath'], `${name}.resticPath`);
  return {
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(bandwidthKiBps !== undefined ? { bandwidthKiBps } : {}),
    ...(autoSyncEnabled !== undefined ? { autoSyncEnabled } : {}),
    ...(launchAtLogin !== undefined ? { launchAtLogin } : {}),
    ...(quotaCeilingFraction !== undefined ? { quotaCeilingFraction } : {}),
    ...(rclonePath !== undefined ? { rclonePath } : {}),
    ...(scrambleCliPath !== undefined ? { scrambleCliPath } : {}),
    ...(resticPath !== undefined ? { resticPath } : {}),
  };
}

/**
 * A binary-path field, `null` for "resolve via PATH", or absent.
 *
 * Absoluteness is deliberately NOT checked here: the daemon may be on another OS entirely (the same
 * reason `fsPath` above is permissive about shape), so this side checks only what is never
 * legitimate over an IPC boundary and lets the machine that has to spawn the thing judge the path.
 */
function binaryPath(value: unknown, name: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return fsPath(value, name);
}

const QUOTA_CHOICES: readonly QuotaChoice[] = ['wait', 'today-only', 'daily', 'dismiss'];

/**
 * Shape-check a quota decision.
 *
 * Only that it is one of the four the protocol defines — whether *this* folder may take *this*
 * choice is the daemon's call, made against the same `choices` array it advertised. Deciding that
 * here would put the rule in two places and let them drift.
 */
export function quotaChoice(value: unknown): QuotaChoice {
  if (typeof value !== 'string' || !QUOTA_CHOICES.includes(value as QuotaChoice)) {
    throw new ValidationError(`choice must be one of: ${QUOTA_CHOICES.join(', ')}`);
  }
  return value as QuotaChoice;
}
