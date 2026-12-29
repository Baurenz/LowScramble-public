/**
 * Schema migration + defensive load for `global.json` and `device.json`.
 *
 * ## The rule this file follows
 *
 * **A malformed config never crashes the daemon, and never silently deletes more than the field it
 * came from.** These documents are the daemon's only memory of what the user configured; the
 * failure mode of "throw on a bad field" is a service that will not start until someone SSHes in,
 * and the failure mode of "reset to defaults" is every folder pair on the machine gone. So each
 * field is repaired independently, and every repair is recorded in {@link MigrationReport.repairs}
 * for the caller to log.
 *
 * Two things are *not* repaired:
 *
 *  - **A document from a newer schema version** throws {@link SettingsSchemaTooNewError}. We cannot
 *    know what fields a future version added, and loading it would mean re-serialising the parts we
 *    understand and dropping the rest — silently destroying the newer daemon's configuration. This
 *    matters here specifically because `global.json` is a *synced* file: a device still on the old
 *    version would otherwise round-trip the newer document down to its own schema and push the
 *    truncated version back out.
 *  - **A folder pair whose `localPath` does not currently exist** is kept, not dropped. The path
 *    could be an unmounted NAS share or a disconnected external disk; treating "not mounted right
 *    now" as "the user removed this folder" would delete configuration on a reboot-ordering
 *    accident. Existence is enforced when a pair is *added* (see `vaults/validation.ts`), and the
 *    sync engine must refuse to run a pair whose root is missing rather than treating it as empty.
 *
 * ## v1 → v2 (the only migration so far)
 *
 * v1 is the scaffold schema (commit `df4bc47`):
 *  - `GlobalVaultDef.mode` → `defaultMode` (ADR-0009 made direction per-folder-pair, and the vault
 *    field became the default for newly-added pairs).
 *  - `DeviceSettings.folderMappings: Record<vaultId, {localPath, remoteSubpath}[]>` →
 *    `folderPairs: Record<vaultId, FolderPair[]>`, gaining `id`, `mode`, `enabled` and `excludes`.
 *    Each mapping gets a fresh UUID and inherits the vault's v1 `mode` as its own — that is the
 *    behaviour-preserving choice, since in v1 the vault's mode *was* the mode of all its folders.
 *  - `DeviceSettings` gained `schemaVersion`, `autoSyncEnabled` and `launchAtLogin`.
 *
 * ## v2 → v3
 *
 * `GlobalVaultDef` gained `encryption` (ADR-0014), because the client-side `rclone crypt` layer
 * became opt-in rather than mandatory. Every v2 vault necessarily had that layer, so the migration
 * stamps them all `passphrase` — see {@link migrateGlobalVault} for why that direction is the only
 * safe one. No other field changed, and `device.json` is untouched (it stays at v2).
 *
 * ## v3 → v4 (device.json only)
 *
 * `DeviceSettings` gained `machineBackups`. Like `directTargets` before it, its absence on an older
 * document is indistinguishable from "none configured yet", so it needs no version gate — the bump
 * exists so an older build refuses the file outright rather than silently erasing a machine backup
 * on its next unrelated write. `global.json` is untouched (it stays at v3).
 *
 * ## v4 → v5 (device.json only) — the folder-centric model
 *
 * `folderPairs` (per vault) and `directFolderPairs` (per direct target) — two unrelated shapes for
 * "a thing being synced" — collapse into one `folders: SyncFolder[]`, where a folder carries its
 * `localPath` once and lists N *destinations* (a Scramble vault, a direct target, or both). See
 * `folders/types.ts` for why.
 *
 * Below v5, `migrateFolders` parses the two legacy shapes with the SAME `migrateFolderPair` /
 * `migrateDirectFolderPair` this file has always used (so every existing tolerance — a missing
 * localPath is kept, an unsafe id is reassigned rather than dropping the pair — still applies
 * unchanged), then runs `deriveFolders` to group them by local path. Every id that names something
 * on disk is carried through verbatim: a vault pair's id becomes both its `ScrambleDestination.id`
 * and (if it is the first pair found at that path) the `SyncFolder.id`, because it is the bisync
 * workdir segment, the `QuotaHoldStore` key and the `UploadLedger` reservation key — a fresh id
 * would orphan the baseline and drop a live quota hold. A direct pair's id becomes its
 * `DirectDestination.id`, preserving `lastSyncedAt`/`lastResult`.
 *
 * One consequence of that reuse needs its own gate: a direct pair's id was never interpolated into
 * a filesystem path before (direct sync was one-way only, no baseline, no workdir), so
 * `migrateDirectFolderPair` only ever checked it was a non-empty string. Now that a direct
 * destination CAN be two-way (§ Phase 6), its id needs the same `isPathSegment` safety a vault
 * pair's id has always had — `sweepFolderAndDestinationIds` enforces that on every destination,
 * of either kind, reassigning (never dropping) an unsafe one: it names nothing on disk yet, so the
 * only cost is a fresh (empty) baseline on its first two-way run.
 *
 * `global.json` is untouched (it stays at v3) and `DEVICE_SETTINGS_SCHEMA_VERSION` moves straight
 * from 4 to 5 — 4 is never redefined, because a daemon still on it would read a redefined v4
 * document as "nothing to migrate" and then erase `folders` on its next unrelated write.
 */

import { randomUUID } from 'node:crypto';
import { isUploadPriority } from '../vaults/types.js';
import type { FolderPair, VaultEncryption, VaultMode } from '../vaults/types.js';
import {
  isFilenameEncryption,
  isVaultEncryption,
  isVaultMode,
  normaliseExcludes,
  normaliseLocalPath,
  normaliseRemoteSubpath,
  normaliseVaultRemotePath,
} from '../vaults/validation.js';
import type { DirectFolderPair, DirectTarget } from '../direct/types.js';
import { validateDirectPairEvents, type DirectPairEvents } from '../direct/events/config.js';
import { deriveFolders } from '../folders/derive.js';
import type { DestinationRunResult, SyncDestination, SyncFolder } from '../folders/types.js';
import {
  DEFAULT_DAILY_BUDGET_BYTES,
  DEFAULT_RESERVE_BYTES,
  DEFAULT_RETENTION,
  MIN_DAILY_BUDGET_BYTES,
  MIN_RESERVE_BYTES,
  MAX_BURST_WINDOW_MINUTES,
  UNREADABLE_SAMPLE_LIMIT,
  normaliseRepoPath,
  normaliseSourcePath,
  sourcePathsOverlap,
  type BackupRetention,
  type MachineBackup,
  type MachineBackupExecutor,
  type MachineBackupPhase,
  type MachineBackupRun,
  type MachineBackupStopReason,
  type MachineRetentionOutcome,
  type MachineWindowSpend,
  type MachineOs,
} from '../backup/types.js';
import { readPersistedProofs } from '../backup/proof.js';
import { DAMAGED_SNAPSHOT_LIMIT } from '../backup/shadowCopy.js';
import { isPathSegment } from './paths.js';
import {
  DEVICE_SETTINGS_SCHEMA_VERSION,
  GLOBAL_SETTINGS_SCHEMA_VERSION,
  type DeviceSettings,
  type GlobalSettings,
  type GlobalVaultDef,
} from './types.js';

/** Default `defaults.syncIntervalSeconds` — 15 minutes. */
export const DEFAULT_SYNC_INTERVAL_SECONDS = 900;

/** Thrown when a config file was written by a newer version of LowScramble. */
export class SettingsSchemaTooNewError extends Error {
  readonly file: string;
  readonly found: number;
  readonly supported: number;
  constructor(file: string, found: number, supported: number) {
    super(
      `${file} has schemaVersion ${found}, but this build only understands up to ${supported}. ` +
        `Refusing to load it — rewriting it at the older schema would discard whatever the newer ` +
        `version stored. Upgrade LowScramble on this device.`,
    );
    this.name = 'SettingsSchemaTooNewError';
    this.file = file;
    this.found = found;
    this.supported = supported;
  }
}

export interface MigrationReport {
  /** Schema version found on disk, or `undefined` for a fresh/absent document. */
  foundVersion?: number;
  /** True when the document was written by an older schema and had to be upgraded. */
  migrated: boolean;
  /** Human-readable description of every field that was defaulted, coerced or dropped. */
  repairs: string[];
}

export interface LoadResult<T> {
  doc: T;
  report: MigrationReport;
}

// ── small coercion helpers ───────────────────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isoOrUndefined(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))) {
    return value;
  }
  return undefined;
}

function isoOr(value: unknown, fallback: string): string {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value;
  return fallback;
}

function positiveInt(value: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > max) {
    return undefined;
  }
  return value;
}

/**
 * Like {@link positiveInt}, but 0 is a legitimate stored value. Only for fields whose 0 means a
 * real client-written state rather than "nothing there" — today that is `burstWindowMinutes`,
 * where 0 IS the off switch.
 */
function nonNegativeInt(value: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    return undefined;
  }
  return value;
}

function nonEmptyString(value: unknown, maxLength = 512): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  if (trimmed.includes('\0')) return undefined;
  return trimmed;
}

// ── global.json ──────────────────────────────────────────────────────────────────────────────

export function defaultGlobalSettings(now: string): GlobalSettings {
  return {
    schemaVersion: GLOBAL_SETTINGS_SCHEMA_VERSION,
    vaults: [],
    defaults: { syncIntervalSeconds: DEFAULT_SYNC_INTERVAL_SECONDS },
    updatedAt: now,
  };
}

export interface GlobalLoadContext {
  now: string;
}

/**
 * Parse, migrate and repair a `global.json` document.
 *
 * The result is **rebuilt field by field from an allowlist**, never spread from the input. That is
 * what makes `assertGlobalIsSyncSafe` a backstop rather than the only line of defence: an unknown
 * `passphrase` key in the file on disk cannot survive a load/save round trip even in principle.
 */
export function loadGlobalDocument(raw: unknown, ctx: GlobalLoadContext): LoadResult<GlobalSettings> {
  const repairs: string[] = [];

  if (raw === undefined || raw === null) {
    return { doc: defaultGlobalSettings(ctx.now), report: { migrated: false, repairs } };
  }
  if (!isRecord(raw)) {
    repairs.push('global.json was not a JSON object; replaced with defaults.');
    return { doc: defaultGlobalSettings(ctx.now), report: { migrated: false, repairs } };
  }

  const rawVersion = raw['schemaVersion'];
  let version: number;
  if (typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion > 0) {
    version = rawVersion;
  } else {
    version = 1;
    repairs.push('global.json had no usable schemaVersion; assumed v1.');
  }
  if (version > GLOBAL_SETTINGS_SCHEMA_VERSION) {
    throw new SettingsSchemaTooNewError('global.json', version, GLOBAL_SETTINGS_SCHEMA_VERSION);
  }

  const vaults: GlobalVaultDef[] = [];
  const seenIds = new Set<string>();
  const rawVaults = raw['vaults'];
  if (rawVaults !== undefined && !Array.isArray(rawVaults)) {
    repairs.push('global.json "vaults" was not an array; treated as empty.');
  }
  for (const [index, entry] of (Array.isArray(rawVaults) ? rawVaults : []).entries()) {
    const migrated = migrateGlobalVault(entry, index, version, repairs);
    if (migrated === undefined) continue;
    if (seenIds.has(migrated.id)) {
      repairs.push(`Dropped duplicate vault id ${JSON.stringify(migrated.id)} from global.json.`);
      continue;
    }
    seenIds.add(migrated.id);
    vaults.push(migrated);
  }

  const rawDefaults = isRecord(raw['defaults']) ? raw['defaults'] : {};
  const interval = positiveInt(rawDefaults['syncIntervalSeconds'], 365 * 24 * 3600);
  if (rawDefaults['syncIntervalSeconds'] !== undefined && interval === undefined) {
    repairs.push('global.json defaults.syncIntervalSeconds was invalid; reset to the default.');
  }
  const bandwidth = positiveInt(rawDefaults['bandwidthKiBps'], 10 ** 9);
  if (rawDefaults['bandwidthKiBps'] !== undefined && bandwidth === undefined) {
    repairs.push('global.json defaults.bandwidthKiBps was invalid; dropped.');
  }

  const doc: GlobalSettings = {
    schemaVersion: GLOBAL_SETTINGS_SCHEMA_VERSION,
    vaults,
    defaults: {
      syncIntervalSeconds: interval ?? DEFAULT_SYNC_INTERVAL_SECONDS,
      ...(bandwidth !== undefined ? { bandwidthKiBps: bandwidth } : {}),
    },
    updatedAt: isoOr(raw['updatedAt'], ctx.now),
  };

  return {
    doc,
    report: {
      foundVersion: version,
      migrated: version < GLOBAL_SETTINGS_SCHEMA_VERSION,
      repairs,
    },
  };
}

function migrateGlobalVault(
  entry: unknown,
  index: number,
  version: number,
  repairs: string[],
): GlobalVaultDef | undefined {
  if (!isRecord(entry)) {
    repairs.push(`Dropped global.json vaults[${index}]: not an object.`);
    return undefined;
  }
  const id = nonEmptyString(entry['id'], 128);
  if (id === undefined) {
    repairs.push(`Dropped global.json vaults[${index}]: missing or invalid id.`);
    return undefined;
  }
  // A vault id is interpolated into `state/<vaultId>/` AND is the SecretStore key namespace, so it
  // cannot be repaired by reassignment the way a folder-pair id can — a new id would orphan the
  // crypt key and lose access to the vault. Dropping is the only safe repair. Left in place, an id
  // like `../../etc` fails `assertGlobalIsSyncSafe` on the NEXT save of *any* vault, which would
  // freeze every settings write on this device. `global.json` is synced, so the bad id can arrive
  // from another device rather than from local corruption.
  if (!isPathSegment(id)) {
    repairs.push(
      `Dropped global.json vaults[${index}]: id ${JSON.stringify(id)} is not a safe path ` +
        `segment (it is interpolated into the bisync state directory).`,
    );
    return undefined;
  }
  const name = nonEmptyString(entry['name'], 128) ?? `Vault ${id.slice(0, 8)}`;
  if (nonEmptyString(entry['name'], 128) === undefined) {
    repairs.push(`Vault ${id}: invalid name; renamed to ${JSON.stringify(name)}.`);
  }

  // v1 stored the direction as `mode`; v2 renamed it to `defaultMode` (ADR-0009).
  const rawMode = version < 2 ? (entry['mode'] ?? entry['defaultMode']) : entry['defaultMode'];
  let defaultMode: VaultMode;
  if (isVaultMode(rawMode)) {
    defaultMode = rawMode;
  } else {
    defaultMode = 'sync';
    repairs.push(`Vault ${id}: invalid mode; defaulted to "sync".`);
  }

  let scrambleRemotePath: string;
  try {
    scrambleRemotePath = normaliseVaultRemotePath(entry['scrambleRemotePath']);
  } catch {
    scrambleRemotePath = `vaults/${id.toLowerCase()}`;
    repairs.push(
      `Vault ${id}: invalid scrambleRemotePath; reset to ${JSON.stringify(scrambleRemotePath)}.`,
    );
  }

  // ADR-0014. **The default here is `passphrase`, and that asymmetry is deliberate**: it describes
  // ciphertext that already exists in the cloud, not a preference.
  //
  //  - Every vault written before v3 predates the choice and therefore *is* an rclone-crypt vault.
  //  - Reading a crypt vault as `scramble` would hand rclone encrypted blobs as if they were plain
  //    files — it would sync garbage-named ciphertext down and plaintext up into an encrypted tree.
  //    Reading a plain vault as `passphrase` merely fails to decrypt: loud, immediate, harmless.
  //
  // So on any doubt — old document, missing field, unrecognised value — assume the layer is there.
  // New vaults default to `scramble` at *creation* (VaultManager), which is a different question.
  //
  // Note the version gate is on the DOCUMENT, not on whether the field parses. A pre-v3 document
  // cannot have meant anything by an `encryption` key — the field did not exist when it was
  // written — so a v2 file carrying `encryption: "scramble"` is corruption, a hand-edit, or a
  // buggy intermediate build, never a statement of fact about the ciphertext. `global.json` is a
  // synced file read by a mixed-version fleet, which is exactly why it is not taken at face value.
  let encryption: VaultEncryption;
  if (version < 3) {
    encryption = 'passphrase';
    if (entry['encryption'] !== undefined && entry['encryption'] !== 'passphrase') {
      repairs.push(
        `Vault ${id}: ignored encryption ${JSON.stringify(entry['encryption'])} on a v${version} ` +
          `document — vaults written before v3 always carry the crypt layer.`,
      );
    }
  } else if (isVaultEncryption(entry['encryption'])) {
    encryption = entry['encryption'];
  } else {
    encryption = 'passphrase';
    repairs.push(
      `Vault ${id}: invalid encryption; assumed "passphrase" (the safe reading — treating an ` +
        `encrypted vault as plain would corrupt it).`,
    );
  }

  const rawCrypt = isRecord(entry['crypt']) ? entry['crypt'] : {};
  const filenameEncryption = isFilenameEncryption(rawCrypt['filename_encryption'])
    ? rawCrypt['filename_encryption']
    : isFilenameEncryption(rawCrypt['filenameEncryption'])
      ? rawCrypt['filenameEncryption']
      : undefined;
  if (filenameEncryption === undefined && rawCrypt['filenameEncryption'] !== undefined) {
    repairs.push(`Vault ${id}: invalid crypt.filenameEncryption; defaulted to "standard".`);
  }
  const directoryNameEncryption =
    typeof rawCrypt['directoryNameEncryption'] === 'boolean'
      ? rawCrypt['directoryNameEncryption']
      : true;

  const createdAt = isoOrUndefined(entry['createdAt']);
  const updatedAt = isoOrUndefined(entry['updatedAt']);

  const rawSchedule = isRecord(entry['schedule']) ? entry['schedule'] : {};
  const intervalSeconds = positiveInt(rawSchedule['intervalSeconds'], 365 * 24 * 3600);
  const watch = typeof rawSchedule['watch'] === 'boolean' ? rawSchedule['watch'] : undefined;

  return {
    id,
    name,
    scrambleRemotePath,
    defaultMode,
    encryption,
    crypt: {
      filenameEncryption: filenameEncryption ?? 'standard',
      directoryNameEncryption,
    },
    schedule: {
      ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
      ...(watch !== undefined ? { watch } : {}),
    },
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

// ── device.json ──────────────────────────────────────────────────────────────────────────────

export interface DeviceLoadContext {
  now: string;
  /** `os.hostname()` — the default `deviceName`. */
  hostname: string;
  /** UUID source; injectable for deterministic tests. Used for missing folder-pair ids. */
  newId?: () => string;
  /**
   * Device id to adopt when the document has none (first run, or a corrupted field). `SettingsStore`
   * passes the id it already generated so that a first run does not burn two UUIDs — and, more
   * importantly, so the id it reports before `load()` is the one that ends up on disk.
   */
  deviceId?: string;
  /** v1→v2 only: the vault's v1 `mode`, so migrated pairs keep their original direction. */
  vaultDefaultMode?: (vaultId: string) => VaultMode | undefined;
  /** Vault ids from this SAME load's `global.json` — scopes which `vaultId` a folder's Scramble
   * destination may reference. `SettingsStore.load()` always supplies it; omitted only by test call
   * sites that do not care about that particular check (see `migrateFolders`). */
  validVaultIds?: ReadonlySet<string>;
}

export function defaultDeviceSettings(ctx: DeviceLoadContext): DeviceSettings {
  const newId = ctx.newId ?? randomUUID;
  return {
    schemaVersion: DEVICE_SETTINGS_SCHEMA_VERSION,
    deviceId: ctx.deviceId ?? newId(),
    deviceName: ctx.hostname,
    folders: [],
    directTargets: [],
    machineBackups: [],
    autoSyncEnabled: true,
    launchAtLogin: false,
    updatedAt: ctx.now,
  };
}

/** Parse, migrate and repair a `device.json` document. Same contract as {@link loadGlobalDocument}. */
export function loadDeviceDocument(raw: unknown, ctx: DeviceLoadContext): LoadResult<DeviceSettings> {
  const repairs: string[] = [];
  const newId = ctx.newId ?? randomUUID;

  if (raw === undefined || raw === null) {
    return { doc: defaultDeviceSettings(ctx), report: { migrated: false, repairs } };
  }
  if (!isRecord(raw)) {
    repairs.push('device.json was not a JSON object; replaced with defaults.');
    return { doc: defaultDeviceSettings(ctx), report: { migrated: false, repairs } };
  }

  const rawVersion = raw['schemaVersion'];
  let version: number;
  if (typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion > 0) {
    version = rawVersion;
  } else {
    // v1 device documents carried no schemaVersion at all — that absence *is* the v1 marker.
    version = 1;
    repairs.push('device.json had no usable schemaVersion; assumed v1.');
  }
  if (version > DEVICE_SETTINGS_SCHEMA_VERSION) {
    throw new SettingsSchemaTooNewError('device.json', version, DEVICE_SETTINGS_SCHEMA_VERSION);
  }

  const deviceId = nonEmptyString(raw['deviceId'], 128);
  if (deviceId === undefined) repairs.push('device.json had no usable deviceId; generated a new one.');
  const deviceName = nonEmptyString(raw['deviceName'], 128);
  if (raw['deviceName'] !== undefined && deviceName === undefined) {
    repairs.push('device.json deviceName was invalid; reset to the hostname.');
  }

  // `directTargets` is new at v3; absent on any pre-existing document, which is indistinguishable
  // from "no direct targets configured yet" — no version gate needed. Parsed BEFORE folders: a
  // direct destination references a target id, so `migrateFolders` needs the validated list first.
  const directTargets: DirectTarget[] = [];
  const seenTargetIds = new Set<string>();
  const rawTargets = raw['directTargets'];
  if (rawTargets !== undefined && !Array.isArray(rawTargets)) {
    repairs.push('device.json "directTargets" was not an array; treated as empty.');
  }
  for (const [index, entry] of (Array.isArray(rawTargets) ? rawTargets : []).entries()) {
    const target = migrateDirectTarget(entry, index, newId, ctx.now, repairs);
    if (target === undefined) continue;
    if (seenTargetIds.has(target.id)) {
      repairs.push(`Dropped duplicate direct-target id ${JSON.stringify(target.id)}.`);
      continue;
    }
    seenTargetIds.add(target.id);
    directTargets.push(target);
  }

  // v5+: `folders`. Below v5: the legacy `folderPairs`/`directFolderPairs` shapes, grouped by
  // local path — see the v4→v5 module docs for exactly what is preserved and why.
  const folders = migrateFolders({
    raw,
    version,
    directTargets,
    validVaultIds: ctx.validVaultIds,
    newId,
    now: ctx.now,
    ...(ctx.vaultDefaultMode !== undefined ? { vaultDefaultMode: ctx.vaultDefaultMode } : {}),
    repairs,
  });

  // `machineBackups` is new at v4; absent on any pre-existing document, which is indistinguishable
  // from "no machine backups configured yet" — no version gate needed, same as `directTargets`.
  const machineBackups: MachineBackup[] = [];
  const seenMachineIds = new Set<string>();
  const seenRepoPaths = new Set<string>();
  const rawMachines = raw['machineBackups'];
  if (rawMachines !== undefined && !Array.isArray(rawMachines)) {
    repairs.push('device.json "machineBackups" was not an array; treated as empty.');
  }
  for (const [index, entry] of (Array.isArray(rawMachines) ? rawMachines : []).entries()) {
    const machine = migrateMachineBackup(entry, index, newId, ctx.now, repairs);
    if (machine === undefined) continue;
    if (seenMachineIds.has(machine.id)) {
      repairs.push(`Dropped duplicate machine-backup id ${JSON.stringify(machine.id)}.`);
      continue;
    }
    // Two machines writing one restic repository share a snapshot list and a retention policy, so
    // each would age out the other's restore points. Keeping the first is the conservative repair:
    // the second's configuration is recoverable by hand, a deleted restore point is not.
    if (seenRepoPaths.has(machine.repoPath)) {
      repairs.push(
        `Dropped machine backup ${machine.id}: repository ${JSON.stringify(machine.repoPath)} is ` +
          `already used by another machine, and two writers would delete each other's restore points.`,
      );
      continue;
    }
    seenMachineIds.add(machine.id);
    seenRepoPaths.add(machine.repoPath);
    machineBackups.push(machine);
  }

  const bandwidthKiBps = positiveInt(raw['bandwidthKiBps'], 10 ** 9);
  if (raw['bandwidthKiBps'] !== undefined && bandwidthKiBps === undefined) {
    repairs.push('device.json bandwidthKiBps was invalid; dropped.');
  }

  // The planning ceiling ("size of a day"). This loader rebuilds the document field by field and
  // never spreads `raw`, so a field omitted here is silently DISCARDED on every load — and, worse,
  // permanently erased from disk by the next unrelated `updateDevice()` write. A user who lowered
  // this device's appetite to leave room for another device would have it reset to the 0.8 default
  // on the next daemon restart, with nothing said.
  const ceiling = ceilingFractionOrDrop(raw['quotaCeilingFraction'], repairs);

  const rclonePath = absolutePathOrDrop(raw['rclonePath'], 'rclonePath', repairs);
  const scrambleCliPath = absolutePathOrDrop(raw['scrambleCliPath'], 'scrambleCliPath', repairs);
  const resticPath = absolutePathOrDrop(raw['resticPath'], 'resticPath', repairs);

  const doc: DeviceSettings = {
    schemaVersion: DEVICE_SETTINGS_SCHEMA_VERSION,
    deviceId: deviceId ?? ctx.deviceId ?? newId(),
    deviceName: deviceName ?? ctx.hostname,
    folders,
    directTargets,
    machineBackups,
    ...(bandwidthKiBps !== undefined ? { bandwidthKiBps } : {}),
    ...(ceiling !== undefined ? { quotaCeilingFraction: ceiling } : {}),
    autoSyncEnabled:
      typeof raw['autoSyncEnabled'] === 'boolean' ? raw['autoSyncEnabled'] : true,
    launchAtLogin: typeof raw['launchAtLogin'] === 'boolean' ? raw['launchAtLogin'] : false,
    ...(rclonePath !== undefined ? { rclonePath } : {}),
    ...(scrambleCliPath !== undefined ? { scrambleCliPath } : {}),
    ...(resticPath !== undefined ? { resticPath } : {}),
    updatedAt: isoOr(raw['updatedAt'], ctx.now),
  };

  return {
    doc,
    report: {
      foundVersion: version,
      migrated: version < DEVICE_SETTINGS_SCHEMA_VERSION,
      repairs,
    },
  };
}

/**
 * `quotaCeilingFraction`, or `undefined` to fall back to the default.
 *
 * Range-checked rather than clamped, and NOTED when dropped. Silently clamping a hand-edited `0`
 * up to the 0.05 floor would leave the user's file saying one thing and the daemon doing another;
 * dropping it with a repair note means the fallback is the documented default and the user is told.
 */
function ceilingFractionOrDrop(value: unknown, repairs: string[]): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.05 || value > 1) {
    repairs.push(
      'device.json quotaCeilingFraction was not a number between 0.05 and 1; dropped (using the default).',
    );
    return undefined;
  }
  return value;
}

function absolutePathOrDrop(
  value: unknown,
  field: string,
  repairs: string[],
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim().length === 0) return undefined;
  try {
    return normaliseLocalPath(value, field);
  } catch {
    repairs.push(`device.json ${field} was not an absolute path; dropped (will resolve via PATH).`);
    return undefined;
  }
}

function migrateFolderPair(
  entry: unknown,
  vaultId: string,
  index: number,
  inheritedMode: VaultMode | undefined,
  newId: () => string,
  repairs: string[],
): FolderPair | undefined {
  if (!isRecord(entry)) {
    repairs.push(`Vault ${vaultId}: dropped folder pair [${index}] (not an object).`);
    return undefined;
  }

  // NOTE: existence of localPath is deliberately NOT checked here — see the module docs.
  let localPath: string;
  try {
    localPath = normaliseLocalPath(entry['localPath']);
  } catch (err) {
    repairs.push(
      `Vault ${vaultId}: dropped folder pair [${index}] — ${(err as Error).message}`,
    );
    return undefined;
  }

  let remoteSubpath: string;
  try {
    remoteSubpath = normaliseRemoteSubpath(entry['remoteSubpath'] ?? '');
  } catch (err) {
    repairs.push(
      `Vault ${vaultId}: dropped folder pair [${index}] — ${(err as Error).message}`,
    );
    return undefined;
  }

  // Unlike a vault id, a folder-pair id names nothing outside `state/<vaultId>/<pairId>/`, so an
  // unusable one is repaired by REASSIGNMENT rather than by dropping the pair — that keeps the
  // user's localPath/remoteSubpath configuration. The cost is a fresh (empty) bisync workdir, i.e.
  // the pair needs an explicit resync, which `SyncEngine` already refuses to run without.
  const rawId = nonEmptyString(entry['id'], 128);
  const id = isPathSegment(rawId) ? rawId : newId();
  if (rawId === undefined) {
    repairs.push(`Vault ${vaultId}: folder pair for ${remoteSubpath || '<root>'} had no id; assigned ${id}.`);
  } else if (rawId !== id) {
    repairs.push(
      `Vault ${vaultId}: folder pair id ${JSON.stringify(rawId)} is not a safe path segment; ` +
        `reassigned ${id}. The pair keeps its folders but needs a resync.`,
    );
  }

  const mode = isVaultMode(entry['mode']) ? entry['mode'] : (inheritedMode ?? 'sync');
  if (!isVaultMode(entry['mode']) && entry['mode'] !== undefined) {
    repairs.push(`Vault ${vaultId}: folder pair ${id} had an invalid mode; using ${mode}.`);
  }

  let excludes: string[];
  try {
    excludes = normaliseExcludes(entry['excludes']);
  } catch {
    excludes = [];
    repairs.push(`Vault ${vaultId}: folder pair ${id} had invalid excludes; cleared them.`);
  }

  // An unreadable priority falls back to `normal` silently rather than being repaired loudly: it
  // orders runs and nothing else, so the worst a wrong one does is start a folder in the wrong
  // order once. Not worth a repair note the user has to read.
  const priority = isUploadPriority(entry['uploadPriority']) ? entry['uploadPriority'] : undefined;

  return {
    id,
    localPath,
    remoteSubpath,
    mode,
    enabled: typeof entry['enabled'] === 'boolean' ? entry['enabled'] : true,
    excludes,
    ...(priority !== undefined && priority !== 'normal' ? { uploadPriority: priority } : {}),
  };
}

// ── direct sync targets (no Scramble Cloud involved — see direct/types.ts) ─────────────────────

function migrateDirectTarget(
  entry: unknown,
  index: number,
  newId: () => string,
  now: string,
  repairs: string[],
): DirectTarget | undefined {
  if (!isRecord(entry)) {
    repairs.push(`Dropped device.json directTargets[${index}]: not an object.`);
    return undefined;
  }
  // A direct-target id names no filesystem path (unlike a vault id — no bisync workdir, no
  // SecretStore namespace), so an unusable one is repaired by reassignment, not by dropping the
  // target and orphaning its folder pairs.
  const rawId = nonEmptyString(entry['id'], 128);
  const id = rawId ?? newId();
  if (rawId === undefined) {
    repairs.push(`device.json directTargets[${index}] had no usable id; assigned ${id}.`);
  }
  const displayName = nonEmptyString(entry['displayName'], 128) ?? `Target ${id.slice(0, 8)}`;
  const host = nonEmptyString(entry['host'], 256);
  const sshUser = nonEmptyString(entry['sshUser'], 128);
  if (host === undefined || sshUser === undefined) {
    repairs.push(`Dropped direct target ${id}: missing host or sshUser.`);
    return undefined;
  }
  const port = positiveInt(entry['port'], 65535);
  if (entry['port'] !== undefined && port === undefined) {
    repairs.push(`Direct target ${id}: invalid port; using the default (22).`);
  }
  let sshKeyPath: string;
  try {
    sshKeyPath = normaliseLocalPath(entry['sshKeyPath'], 'sshKeyPath');
  } catch (err) {
    repairs.push(`Dropped direct target ${id}: ${(err as Error).message}`);
    return undefined;
  }
  let knownHostsFile: string | undefined;
  if (entry['knownHostsFile'] !== undefined) {
    try {
      knownHostsFile = normaliseLocalPath(entry['knownHostsFile'], 'knownHostsFile');
    } catch {
      repairs.push(`Direct target ${id}: invalid knownHostsFile; dropped.`);
    }
  }
  let defaultRemoteBasePath: string;
  try {
    defaultRemoteBasePath = normaliseRemoteSubpath(
      entry['defaultRemoteBasePath'] ?? '',
      'defaultRemoteBasePath',
    );
  } catch (err) {
    repairs.push(`Direct target ${id}: invalid defaultRemoteBasePath; reset to root — ${(err as Error).message}`);
    defaultRemoteBasePath = '';
  }
  const transfers = positiveInt(entry['transfers'], 32);
  if (entry['transfers'] !== undefined && transfers === undefined) {
    repairs.push(`Direct target ${id}: invalid transfers; using rclone's default.`);
  }
  // Display-only, and validated loosely on purpose: a malformed mirror can at worst make one path
  // un-clickable (the desktop main process re-checks it against the configured shares before opening
  // anything), so dropping the whole target over it would be far worse than keeping it.
  const localMirrorUnc =
    typeof entry['localMirrorUnc'] === 'string' && /^\\\\[^\\]+\\[^\\]+$/.test(entry['localMirrorUnc'])
      ? entry['localMirrorUnc']
      : undefined;
  if (entry['localMirrorUnc'] !== undefined && localMirrorUnc === undefined) {
    repairs.push(`Direct target ${id}: invalid localMirrorUnc; dropped.`);
  }
  const createdAt = isoOrUndefined(entry['createdAt']);
  const updatedAt = isoOrUndefined(entry['updatedAt']);

  return {
    id,
    displayName,
    host,
    sshUser,
    ...(port !== undefined ? { port } : {}),
    sshKeyPath,
    ...(knownHostsFile !== undefined ? { knownHostsFile } : {}),
    defaultRemoteBasePath,
    ...(transfers !== undefined ? { transfers } : {}),
    ...(localMirrorUnc !== undefined ? { localMirrorUnc } : {}),
    createdAt: createdAt ?? now,
    updatedAt: updatedAt ?? now,
  };
}

function migrateDirectFolderPair(
  entry: unknown,
  targetId: string,
  index: number,
  newId: () => string,
  repairs: string[],
): DirectFolderPair | undefined {
  if (!isRecord(entry)) {
    repairs.push(`Direct target ${targetId}: dropped folder pair [${index}] (not an object).`);
    return undefined;
  }

  let localPath: string;
  try {
    localPath = normaliseLocalPath(entry['localPath']);
  } catch (err) {
    repairs.push(`Direct target ${targetId}: dropped folder pair [${index}] — ${(err as Error).message}`);
    return undefined;
  }

  let remoteSubpath: string;
  try {
    remoteSubpath = normaliseRemoteSubpath(entry['remoteSubpath'] ?? '');
  } catch (err) {
    repairs.push(`Direct target ${targetId}: dropped folder pair [${index}] — ${(err as Error).message}`);
    return undefined;
  }

  // Same reasoning as a Vault folder-pair id: names nothing outside settings, so reassign rather
  // than drop.
  const rawId = nonEmptyString(entry['id'], 128);
  const id = rawId ?? newId();
  if (rawId === undefined) {
    repairs.push(
      `Direct target ${targetId}: folder pair for ${remoteSubpath || '<root>'} had no id; assigned ${id}.`,
    );
  }

  let excludes: string[];
  try {
    excludes = normaliseExcludes(entry['excludes']);
  } catch {
    excludes = [];
    repairs.push(`Direct target ${targetId}: folder pair ${id} had invalid excludes; cleared them.`);
  }

  const lastSyncedAt = isoOrUndefined(entry['lastSyncedAt']);
  const rawResult = isRecord(entry['lastResult']) ? entry['lastResult'] : undefined;
  const lastResult =
    rawResult !== undefined && isoOrUndefined(rawResult['at']) !== undefined
      ? {
          at: isoOrUndefined(rawResult['at']) as string,
          ok: rawResult['ok'] === true,
          message: nonEmptyString(rawResult['message'], 512) ?? '',
          ...(rawResult['cancelled'] === true ? { cancelled: true } : {}),
        }
      : undefined;

  return {
    id,
    targetId,
    localPath,
    remoteSubpath,
    // A legacy (pre-schema-5) record predates the `mode` field entirely — it was one-way by
    // construction, so 'backup' is not a guess, it is the only mode that record could ever have had.
    mode: 'backup',
    enabled: typeof entry['enabled'] === 'boolean' ? entry['enabled'] : true,
    excludes,
    ...(lastSyncedAt !== undefined ? { lastSyncedAt } : {}),
    ...(lastResult !== undefined ? { lastResult } : {}),
  };
}

// ── folders (v5+; see folders/types.ts) ─────────────────────────────────────────────────────────

function parseDestinationRunResult(raw: unknown): DestinationRunResult | undefined {
  if (!isRecord(raw)) return undefined;
  const at = isoOrUndefined(raw['at']);
  if (at === undefined) return undefined;
  return {
    at,
    ok: raw['ok'] === true,
    summary: nonEmptyString(raw['summary'], 512) ?? '',
    ...(raw['cancelled'] === true ? { cancelled: true } : {}),
  };
}

/** Native (v5+) destination parser. `validVaultIds`/`validTargetIds` scope references to what the
 * same document actually defines — a destination naming a vault or target that does not exist is
 * dropped, the same repair `directFolderPairs` already made for an unknown `targetId`. */
function parseSyncDestination(
  entry: unknown,
  folderLabel: string,
  index: number,
  /** `undefined` skips the existence check — used only where no global document was loaded
   * alongside this one (rare test paths); the real caller (`SettingsStore.load()`) always has it. */
  validVaultIds: ReadonlySet<string> | undefined,
  validTargetIds: ReadonlySet<string>,
  newId: () => string,
  repairs: string[],
): SyncDestination | undefined {
  if (!isRecord(entry)) {
    repairs.push(`Folder ${folderLabel}: dropped destination [${index}] (not an object).`);
    return undefined;
  }
  const kind = entry['kind'];
  if (kind !== 'scramble' && kind !== 'direct') {
    repairs.push(
      `Folder ${folderLabel}: dropped destination [${index}] — unknown kind ${JSON.stringify(kind)}.`,
    );
    return undefined;
  }

  // Path-segment safety here (not just non-empty) because this id feeds `pairStateDir` for BOTH
  // kinds now — see the v4→v5 module docs. Reassignment, never dropping: it names nothing on disk
  // until a run actually happens.
  const rawId = nonEmptyString(entry['id'], 128);
  const id = isPathSegment(rawId) ? rawId : newId();
  if (rawId === undefined) {
    repairs.push(`Folder ${folderLabel}: destination [${index}] had no id; assigned ${id}.`);
  } else if (rawId !== id) {
    repairs.push(
      `Folder ${folderLabel}: destination id ${JSON.stringify(rawId)} is not a safe path segment; ` +
        `reassigned ${id}. This destination needs a fresh baseline.`,
    );
  }

  let remoteSubpath: string;
  try {
    remoteSubpath = normaliseRemoteSubpath(entry['remoteSubpath'] ?? '');
  } catch (err) {
    repairs.push(`Folder ${folderLabel}: dropped destination ${id} — ${(err as Error).message}`);
    return undefined;
  }

  const mode = isVaultMode(entry['mode']) ? entry['mode'] : 'backup';
  if (!isVaultMode(entry['mode']) && entry['mode'] !== undefined) {
    repairs.push(`Folder ${folderLabel}: destination ${id} had an invalid mode; using "backup".`);
  }

  let excludes: string[];
  try {
    excludes = normaliseExcludes(entry['excludes']);
  } catch {
    excludes = [];
    repairs.push(`Folder ${folderLabel}: destination ${id} had invalid excludes; cleared them.`);
  }

  const base = {
    id,
    remoteSubpath,
    mode,
    enabled: typeof entry['enabled'] === 'boolean' ? entry['enabled'] : true,
    excludes,
    ...(isoOrUndefined(entry['lastSyncedAt']) !== undefined
      ? { lastSyncedAt: isoOrUndefined(entry['lastSyncedAt']) as string }
      : {}),
    ...(parseDestinationRunResult(entry['lastResult']) !== undefined
      ? { lastResult: parseDestinationRunResult(entry['lastResult']) as DestinationRunResult }
      : {}),
  };

  if (kind === 'scramble') {
    const vaultId = nonEmptyString(entry['vaultId'], 128);
    if (vaultId === undefined || (validVaultIds !== undefined && !validVaultIds.has(vaultId))) {
      repairs.push(
        `Folder ${folderLabel}: dropped destination ${id} — no such vault ${JSON.stringify(vaultId)}.`,
      );
      return undefined;
    }
    return { ...base, kind: 'scramble', vaultId };
  }

  const targetId = nonEmptyString(entry['targetId'], 128);
  if (targetId === undefined || !validTargetIds.has(targetId)) {
    repairs.push(
      `Folder ${folderLabel}: dropped destination ${id} — no such direct target ${JSON.stringify(targetId)}.`,
    );
    return undefined;
  }
  // Optional, additive (no schema bump): absent on every older document, which means exactly
  // "no event-triggered sync". Invalid → dropped with a repair line, never half-applied.
  let events: DirectPairEvents | undefined;
  if (entry['events'] !== undefined) {
    try {
      events = validateDirectPairEvents(entry['events'], { targetExists: (t) => validTargetIds.has(t) });
    } catch (err) {
      repairs.push(
        `Folder ${folderLabel}: destination ${id} had an invalid "events" block (${(err as Error).message}); ` +
          'dropped it — event-triggered sync is off for it.',
      );
    }
  }
  return { ...base, kind: 'direct', targetId, ...(events !== undefined ? { events } : {}) };
}

/** Native (v5+) folder parser — mirrors `migrateFolderPair`'s shape for a document that already
 * speaks this schema (a hand edit, or a document round-tripped through a v5+ build). */
function parseSyncFolder(
  entry: unknown,
  index: number,
  validVaultIds: ReadonlySet<string> | undefined,
  validTargetIds: ReadonlySet<string>,
  newId: () => string,
  now: string,
  repairs: string[],
): SyncFolder | undefined {
  if (!isRecord(entry)) {
    repairs.push(`Dropped device.json folders[${index}]: not an object.`);
    return undefined;
  }

  // NOTE: existence of localPath is deliberately NOT checked — same reasoning as migrateFolderPair.
  let localPath: string;
  try {
    localPath = normaliseLocalPath(entry['localPath']);
  } catch (err) {
    repairs.push(`Dropped device.json folders[${index}]: ${(err as Error).message}`);
    return undefined;
  }

  const rawId = nonEmptyString(entry['id'], 128);
  const id = isPathSegment(rawId) ? rawId : newId();
  if (rawId === undefined) {
    repairs.push(`Folder at ${localPath} had no id; assigned ${id}.`);
  } else if (rawId !== id) {
    repairs.push(
      `Folder at ${localPath}: id ${JSON.stringify(rawId)} is not a safe path segment; reassigned ${id}.`,
    );
  }

  const displayName = nonEmptyString(entry['displayName'], 128) ?? id;

  let excludes: string[];
  try {
    excludes = normaliseExcludes(entry['excludes']);
  } catch {
    excludes = [];
    repairs.push(`Folder ${JSON.stringify(displayName)}: invalid excludes; cleared them.`);
  }

  const priority = isUploadPriority(entry['uploadPriority']) ? entry['uploadPriority'] : undefined;
  const scheduleIntervalSeconds = positiveInt(entry['scheduleIntervalSeconds'], 365 * 24 * 3600);
  if (entry['scheduleIntervalSeconds'] !== undefined && scheduleIntervalSeconds === undefined) {
    repairs.push(`Folder ${JSON.stringify(displayName)}: invalid scheduleIntervalSeconds; dropped.`);
  }

  const rawDestinations = entry['destinations'];
  if (rawDestinations !== undefined && !Array.isArray(rawDestinations)) {
    repairs.push(`Folder ${JSON.stringify(displayName)}: "destinations" was not an array; treated as empty.`);
  }
  const destinations: SyncDestination[] = [];
  for (const [i, destEntry] of (Array.isArray(rawDestinations) ? rawDestinations : []).entries()) {
    const dest = parseSyncDestination(destEntry, displayName, i, validVaultIds, validTargetIds, newId, repairs);
    if (dest !== undefined) destinations.push(dest);
  }
  // A folder with no usable destination is nothing at all — not local-only state worth keeping,
  // unlike a FolderPair whose vault got dropped (which cannot happen independently: a folder here
  // IS its destinations).
  if (destinations.length === 0) {
    repairs.push(`Dropped folder ${JSON.stringify(displayName)}: no usable destinations.`);
    return undefined;
  }

  return {
    id,
    displayName,
    localPath,
    excludes,
    enabled: typeof entry['enabled'] === 'boolean' ? entry['enabled'] : true,
    ...(priority !== undefined && priority !== 'normal' ? { uploadPriority: priority } : {}),
    ...(scheduleIntervalSeconds !== undefined ? { scheduleIntervalSeconds } : {}),
    destinations,
    createdAt: isoOrUndefined(entry['createdAt']) ?? now,
    updatedAt: isoOrUndefined(entry['updatedAt']) ?? now,
  };
}

/**
 * Reassign any folder id or destination id that collides or is unsafe, in place, and return the
 * (possibly mutated) list.
 *
 * Two SEPARATE namespaces, deliberately: a folder id and its own first destination's id are equal
 * by construction on every machine migrated from before v5 (`deriveFolders` donates the first
 * constituent pair's id to both), and that equality is harmless — a folder id names nothing on
 * disk, only a destination id does. Duplicate DESTINATION ids are the real hazard: two destinations
 * sharing an id would share a bisync workdir, which is the one way to make one destination's
 * deletions propagate to another.
 *
 * Reassignment, not dropping, in both cases: a folder id is free to change (it names nothing), and
 * an unsafe or colliding destination id has never had a baseline yet under that identity anyway.
 */
function sweepFolderAndDestinationIds(
  folders: SyncFolder[],
  newId: () => string,
  repairs: string[],
): SyncFolder[] {
  const seenFolderIds = new Set<string>();
  const seenDestIds = new Set<string>();
  for (const folder of folders) {
    if (!isPathSegment(folder.id) || seenFolderIds.has(folder.id)) {
      const fresh = newId();
      repairs.push(
        `Folder ${JSON.stringify(folder.displayName)}: id ${JSON.stringify(folder.id)} was unsafe ` +
          `or duplicated; reassigned ${fresh}. A folder id names nothing on disk, so this costs nothing.`,
      );
      folder.id = fresh;
    }
    seenFolderIds.add(folder.id);

    for (const dest of folder.destinations) {
      if (!isPathSegment(dest.id) || seenDestIds.has(dest.id)) {
        const fresh = newId();
        repairs.push(
          `Folder ${JSON.stringify(folder.displayName)}: destination id ${JSON.stringify(dest.id)} ` +
            `was unsafe or duplicated; reassigned ${fresh}. This destination needs a fresh baseline.`,
        );
        dest.id = fresh;
      }
      seenDestIds.add(dest.id);
    }
  }
  return folders;
}

export interface MigrateFoldersInput {
  raw: Record<string, unknown>;
  version: number;
  directTargets: readonly DirectTarget[];
  /** Vault ids this SAME document's `global.json` load produced — scopes destination references.
   * `undefined` skips that check (see `parseSyncDestination`); `SettingsStore.load()` always has it. */
  validVaultIds: ReadonlySet<string> | undefined;
  newId: () => string;
  now: string;
  /** v1→v2 only: the vault's v1 `mode`, so migrated pairs keep their original direction. */
  vaultDefaultMode?: (vaultId: string) => VaultMode | undefined;
  repairs: string[];
}

/**
 * Produce `DeviceSettings.folders` from whatever shape the document is actually in.
 *
 * Below v5: parses the legacy `folderPairs`/`directFolderPairs` with the SAME `migrateFolderPair` /
 * `migrateDirectFolderPair` used since v1/v3, then groups the result with `deriveFolders` — see the
 * v4→v5 module docs for exactly what is preserved and why. v5+: parses `folders` natively.
 *
 * Either path ends through `sweepFolderAndDestinationIds`, because a hand-edited v5+ document can
 * be just as unsafe as a legacy one — the sweep is not part of "the migration", it is part of
 * loading a folders array from untrusted disk, full stop.
 */
export function migrateFolders(input: MigrateFoldersInput): SyncFolder[] {
  const { raw, version, directTargets, validVaultIds, newId, now, repairs } = input;
  const validTargetIds = new Set(directTargets.map((t) => t.id));

  if (version >= 5) {
    const rawFolders = raw['folders'];
    if (rawFolders !== undefined && !Array.isArray(rawFolders)) {
      repairs.push('device.json "folders" was not an array; treated as empty.');
    }
    const folders: SyncFolder[] = [];
    for (const [index, entry] of (Array.isArray(rawFolders) ? rawFolders : []).entries()) {
      const folder = parseSyncFolder(entry, index, validVaultIds, validTargetIds, newId, now, repairs);
      if (folder !== undefined) folders.push(folder);
    }
    return sweepFolderAndDestinationIds(folders, newId, repairs);
  }

  // v1: `folderMappings`. v2+: `folderPairs`. Identical to the pre-v5 block this replaces.
  const rawPairs = version < 2 ? (raw['folderMappings'] ?? raw['folderPairs']) : raw['folderPairs'];
  const folderPairs: Record<string, FolderPair[]> = {};
  if (isRecord(rawPairs)) {
    for (const [vaultId, list] of Object.entries(rawPairs)) {
      if (!isPathSegment(vaultId)) {
        repairs.push(
          `device.json folder pairs keyed by ${JSON.stringify(vaultId)} were dropped: not a safe ` +
            `path segment, so no vault can carry that id.`,
        );
        continue;
      }
      if (!Array.isArray(list)) {
        repairs.push(`device.json folder pairs for vault ${vaultId} were not an array; dropped.`);
        continue;
      }
      const inheritedMode = input.vaultDefaultMode?.(vaultId);
      const pairs: FolderPair[] = [];
      const seenPairIds = new Set<string>();
      for (const [index, entry] of list.entries()) {
        const pair = migrateFolderPair(entry, vaultId, index, inheritedMode, newId, repairs);
        if (pair === undefined) continue;
        if (seenPairIds.has(pair.id)) {
          repairs.push(`Vault ${vaultId}: dropped duplicate folder-pair id ${pair.id}.`);
          continue;
        }
        seenPairIds.add(pair.id);
        pairs.push(pair);
      }
      if (pairs.length > 0) folderPairs[vaultId] = pairs;
    }
  } else if (rawPairs !== undefined) {
    repairs.push('device.json folder pairs were not an object; treated as empty.');
  }

  const directFolderPairs: Record<string, DirectFolderPair[]> = {};
  const rawDirectPairs = raw['directFolderPairs'];
  if (rawDirectPairs !== undefined && !isRecord(rawDirectPairs)) {
    repairs.push('device.json "directFolderPairs" was not an object; treated as empty.');
  } else if (isRecord(rawDirectPairs)) {
    for (const [targetId, list] of Object.entries(rawDirectPairs)) {
      if (!validTargetIds.has(targetId)) {
        repairs.push(
          `device.json directFolderPairs keyed by ${JSON.stringify(targetId)} dropped: no such ` +
            `direct target.`,
        );
        continue;
      }
      if (!Array.isArray(list)) {
        repairs.push(`device.json direct folder pairs for target ${targetId} were not an array; dropped.`);
        continue;
      }
      const pairs: DirectFolderPair[] = [];
      const seenPairIds = new Set<string>();
      for (const [index, entry] of list.entries()) {
        const pair = migrateDirectFolderPair(entry, targetId, index, newId, repairs);
        if (pair === undefined) continue;
        if (seenPairIds.has(pair.id)) {
          repairs.push(`Direct target ${targetId}: dropped duplicate folder-pair id ${pair.id}.`);
          continue;
        }
        seenPairIds.add(pair.id);
        pairs.push(pair);
      }
      if (pairs.length > 0) directFolderPairs[targetId] = pairs;
    }
  }

  const { folders, notes } = deriveFolders({ folderPairs, directTargets, directFolderPairs, now: () => now });
  repairs.push(...notes);
  return sweepFolderAndDestinationIds(folders, newId, repairs);
}

// ── machine backups (restic; see backup/types.ts) ─────────────────────────────────────────────

/**
 * Repair one `machineBackups` entry, or drop it.
 *
 * The repair/drop line is drawn differently here than for a folder pair, because the fields mean
 * different things. `id` names nothing outside settings, so it is reassigned. `repoPath`, `os` and
 * an explicitly-`mounted` executor all describe **restic's own existing state**, and guessing any
 * of them produces a machine that looks configured and is quietly wrong — a repaired repo path
 * points at an empty repository and reports "no restore point" for a machine that has a fortnight
 * of them, and a repaired OS changes both the mandatory excludes and the VSS decision underneath a
 * repository already seeded with the other set. Dropping surfaces the problem; the repository is
 * untouched and re-adding the machine recovers everything.
 */
function migrateMachineBackup(
  entry: unknown,
  index: number,
  newId: () => string,
  now: string,
  repairs: string[],
): MachineBackup | undefined {
  if (!isRecord(entry)) {
    repairs.push(`Dropped device.json machineBackups[${index}]: not an object.`);
    return undefined;
  }
  const rawId = nonEmptyString(entry['id'], 128);
  const id = rawId ?? newId();
  if (rawId === undefined) {
    repairs.push(`device.json machineBackups[${index}] had no usable id; assigned ${id}.`);
  }
  const displayName = nonEmptyString(entry['displayName'], 128) ?? `Machine ${id.slice(0, 8)}`;

  const os = entry['os'];
  if (os !== 'windows' && os !== 'linux' && os !== 'macos' && os !== 'other') {
    repairs.push(
      `Dropped machine backup ${id}: unknown os ${JSON.stringify(os)}. Guessing it would change ` +
        `which files are excluded and whether a VSS snapshot is attempted.`,
    );
    return undefined;
  }

  let repoPath: string;
  try {
    repoPath = normaliseRepoPath(entry['repoPath']);
  } catch (err) {
    repairs.push(`Dropped machine backup ${id}: ${(err as Error).message}`);
    return undefined;
  }

  const rawSources = Array.isArray(entry['sourcePaths']) ? entry['sourcePaths'] : [];
  const sourcePaths: string[] = [];
  for (const raw of rawSources) {
    let path: string;
    try {
      path = normaliseSourcePath(raw);
    } catch (err) {
      repairs.push(`Machine ${id}: dropped source path — ${(err as Error).message}`);
      continue;
    }
    if (sourcePaths.some((other) => sourcePathsOverlap(path, other))) {
      repairs.push(`Machine ${id}: dropped overlapping source path ${JSON.stringify(path)}.`);
      continue;
    }
    sourcePaths.push(path);
  }
  if (sourcePaths.length === 0) {
    repairs.push(`Dropped machine backup ${id}: no usable source paths.`);
    return undefined;
  }

  const executor = migrateExecutor(entry['executor'], id, repairs);
  if (executor === undefined) return undefined;

  let excludes: string[];
  try {
    excludes = normaliseExcludes(entry['excludes']);
  } catch {
    // Safe to clear: the mandatory excludes are folded in at argv-build time, not stored here, so
    // clearing costs the user's own extra patterns and nothing that protects the run.
    excludes = [];
    repairs.push(`Machine ${id}: invalid excludes; cleared them.`);
  }

  const rawRetention = isRecord(entry['retention']) ? entry['retention'] : {};
  const keepDaily = countOrDefault(rawRetention['keepDaily'], DEFAULT_RETENTION.keepDaily);
  const keepWeekly = countOrDefault(rawRetention['keepWeekly'], DEFAULT_RETENTION.keepWeekly);
  let retention: BackupRetention = { keepDaily, keepWeekly };
  if (keepDaily + keepWeekly < 1) {
    // A stored policy that keeps nothing would delete every restore point on the next retention
    // run. Defaults are the only safe reading of a corrupted one.
    repairs.push(`Machine ${id}: retention kept no snapshots at all; reset to the default.`);
    retention = { ...DEFAULT_RETENTION };
  }

  const dailyBudgetBytes = positiveInt(entry['dailyBudgetBytes'], 1024 ** 4);
  if (entry['dailyBudgetBytes'] !== undefined && dailyBudgetBytes === undefined) {
    repairs.push(`Machine ${id}: invalid dailyBudgetBytes; using the default.`);
  }
  const reserveBytes = positiveInt(entry['reserveBytes'], 1024 ** 4);
  if (entry['reserveBytes'] !== undefined && reserveBytes === undefined) {
    repairs.push(`Machine ${id}: invalid reserveBytes; using the default.`);
  }
  // Raised, never lowered. A document written by a build whose control API still accepted a
  // below-floor figure would otherwise keep a reserve the brake cannot enforce — it only samples
  // the account's allowance once a minute — for the lifetime of the machine, because nothing
  // re-validates a field that is never edited again.
  const budget = Math.max(dailyBudgetBytes ?? DEFAULT_DAILY_BUDGET_BYTES, MIN_DAILY_BUDGET_BYTES);
  if (dailyBudgetBytes !== undefined && budget !== dailyBudgetBytes) {
    repairs.push(`Machine ${id}: dailyBudgetBytes was below the enforceable minimum; raised it.`);
  }
  const reserve = Math.max(reserveBytes ?? DEFAULT_RESERVE_BYTES, MIN_RESERVE_BYTES);
  if (reserveBytes !== undefined && reserve !== reserveBytes) {
    repairs.push(`Machine ${id}: reserveBytes was below the enforceable minimum; raised it.`);
  }

  // Both burst settings are optional and read as written; a dropped one means "feature off", not a
  // default. The window uses the non-negative check because a stored 0 is the client's off switch
  // and positiveInt would have dropped it for being zero.
  const burstWindowMinutes = nonNegativeInt(entry['burstWindowMinutes'], MAX_BURST_WINDOW_MINUTES);
  if (entry['burstWindowMinutes'] !== undefined && burstWindowMinutes === undefined) {
    repairs.push(`Machine ${id}: invalid burstWindowMinutes; dropped it.`);
  }
  const burstReserveBytes = positiveInt(entry['burstReserveBytes'], 1024 ** 4);
  if (entry['burstReserveBytes'] !== undefined && burstReserveBytes === undefined) {
    repairs.push(`Machine ${id}: invalid burstReserveBytes; dropped it.`);
  }
  // Raised, never lowered — the same enforceability argument as reserveBytes above: the burst
  // reserve is the floor that keeps the burst out of the non-retryable quota 403, and a brake that
  // samples once a minute cannot enforce one smaller than the settled minimum.
  const burstReserve =
    burstReserveBytes !== undefined ? Math.max(burstReserveBytes, MIN_RESERVE_BYTES) : undefined;
  if (burstReserveBytes !== undefined && burstReserve !== burstReserveBytes) {
    repairs.push(`Machine ${id}: burstReserveBytes was below the enforceable minimum; raised it.`);
  }

  const firstSnapshotAt = isoOrUndefined(entry['firstSnapshotAt']);
  // Silently dropped rather than repaired: it is a progress figure for a capture that has not
  // finished, so the worst an unreadable one costs is a seed bar that restarts from the next run's
  // bytes. Nothing decides anything on it.
  const seedUploadedBytes = positiveInt(entry['seedUploadedBytes']);
  const windowSpend = migrateWindowSpend(entry['windowSpend'], id, repairs);
  const lastRun = migrateMachineRun(entry['lastRun'], id, repairs);
  const damagedSnapshots = readSnapshotIds(entry['damagedSnapshots']);
  const unverifiedSnapshots = readSnapshotIds(entry['unverifiedSnapshots']);
  const proofs = readPersistedProofs(entry['proofs']);
  const lastRetention = migrateRetentionOutcome(entry['lastRetention']);

  return {
    id,
    displayName,
    os: os as MachineOs,
    repoPath,
    sourcePaths,
    excludes,
    enabled: typeof entry['enabled'] === 'boolean' ? entry['enabled'] : true,
    dailyBudgetBytes: budget,
    reserveBytes: reserve,
    ...(burstWindowMinutes !== undefined ? { burstWindowMinutes } : {}),
    ...(burstReserve !== undefined ? { burstReserveBytes: burstReserve } : {}),
    retention,
    executor,
    ...(firstSnapshotAt !== undefined ? { firstSnapshotAt } : {}),
    ...(seedUploadedBytes !== undefined ? { seedUploadedBytes } : {}),
    ...(windowSpend !== undefined ? { windowSpend } : {}),
    ...(lastRun !== undefined ? { lastRun } : {}),
    ...(damagedSnapshots.length > 0 ? { damagedSnapshots } : {}),
    ...(unverifiedSnapshots.length > 0 ? { unverifiedSnapshots } : {}),
    ...(lastRetention !== undefined ? { lastRetention } : {}),
    ...(proofs.length > 0 ? { proofs } : {}),
    createdAt: isoOrUndefined(entry['createdAt']) ?? now,
    updatedAt: isoOrUndefined(entry['updatedAt']) ?? now,
  };
}

/**
 * `undefined` means "drop the whole machine".
 *
 * An **absent** executor is an older document, and `self` is the correct reading of it — that is
 * the rule the feature is built on. A **malformed `mounted`** one is not: the user deliberately
 * configured the NAS case, and quietly reinterpreting it as `self` would file the NAS's restore
 * points under the executor's hostname and start a second, parallel snapshot chain.
 */
function migrateExecutor(
  raw: unknown,
  machineId: string,
  repairs: string[],
): MachineBackupExecutor | undefined {
  if (raw === undefined || raw === null) return { kind: 'self' };
  if (!isRecord(raw)) {
    repairs.push(`Machine ${machineId}: executor was not an object; assumed this machine runs it.`);
    return { kind: 'self' };
  }
  if (raw['kind'] === 'self') return { kind: 'self' };
  if (raw['kind'] !== 'mounted') {
    repairs.push(
      `Machine ${machineId}: unknown executor kind ${JSON.stringify(raw['kind'])}; assumed this ` +
        `machine runs it.`,
    );
    return { kind: 'self' };
  }

  const snapshotHost = nonEmptyString(raw['snapshotHost'], 253);
  if (snapshotHost === undefined || snapshotHost.includes(',')) {
    repairs.push(
      `Dropped machine backup ${machineId}: its executor says another machine owns the snapshots ` +
        `but names no usable host, and inventing one would start a second snapshot chain.`,
    );
    return undefined;
  }
  let mountPath: string;
  try {
    mountPath = normaliseSourcePath(raw['mountPath'], 'executor.mountPath');
  } catch (err) {
    repairs.push(`Dropped machine backup ${machineId}: ${(err as Error).message}`);
    return undefined;
  }
  return { kind: 'mounted', snapshotHost, mountPath };
}

/**
 * The per-window spending counter — **both halves or neither**.
 *
 * A byte count with no reset time cannot say which window it belongs to, and a reset time with no
 * count says nothing at all, so a half-readable pair is dropped rather than half-believed. Dropping
 * is the lenient direction (the machine gets its budget again for the window in progress) and is
 * accepted here for the same reason it is safe: the reserve is measured against the *account's* own
 * remaining, which no local file can move, so the worst a lost counter costs is this machine's own
 * share for one window — never the 2 GB that stands between the account and a non-retryable 403.
 */
function migrateWindowSpend(
  raw: unknown,
  machineId: string,
  repairs: string[],
): MachineWindowSpend | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    repairs.push(`Machine ${machineId}: windowSpend was not an object; dropped it.`);
    return undefined;
  }
  const resetAt = positiveInt(raw['resetAt']);
  // Zero is a legitimate count (a window opened, nothing spent yet), so this one is not `positiveInt`.
  const bytes = raw['bytes'];
  if (resetAt === undefined || typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0) {
    repairs.push(`Machine ${machineId}: unreadable windowSpend; dropped it.`);
    return undefined;
  }
  return { resetAt, bytes };
}

function readSnapshotIds(raw: unknown): string[] {
  return (Array.isArray(raw) ? (raw as unknown[]) : [])
    .filter((id): id is string => typeof id === 'string' && /^[0-9a-f]{8,64}$/i.test(id))
    .slice(-DAMAGED_SNAPSHOT_LIMIT);
}

/** The last retention outcome is a display fact: unreadable means dropped, never a reason to lose a machine. */
function migrateRetentionOutcome(raw: unknown): MachineRetentionOutcome | undefined {
  if (!isRecord(raw)) return undefined;
  const at = isoOrUndefined(raw['at']);
  if (at === undefined || typeof raw['ok'] !== 'boolean' || typeof raw['message'] !== 'string') return undefined;
  return { at, ok: raw['ok'], message: raw['message'].slice(0, 500) };
}

/** A run record is history: anything unreadable in it is dropped, never a reason to lose a machine. */
function migrateMachineRun(
  raw: unknown,
  machineId: string,
  repairs: string[],
): MachineBackupRun | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    repairs.push(`Machine ${machineId}: lastRun was not an object; dropped.`);
    return undefined;
  }
  const startedAt = isoOrUndefined(raw['startedAt']);
  if (startedAt === undefined) {
    repairs.push(`Machine ${machineId}: lastRun had no usable start time; dropped.`);
    return undefined;
  }
  const phase = raw['phase'];
  const phases = new Set<string>(['queued', 'scanning', 'uploading', 'done', 'stopped', 'error']);
  const finishedAt = isoOrUndefined(raw['finishedAt']);
  const snapshotId = nonEmptyString(raw['snapshotId'], 128);
  const stopped = raw['stopped'];
  const stopReasons = new Set<string>(['user', 'quota-brake', 'paused', 'shutdown']);

  return {
    id: nonEmptyString(raw['id'], 128) ?? `${machineId}-last`,
    machineId,
    startedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    phase: (typeof phase === 'string' && phases.has(phase) ? phase : 'error') as MachineBackupPhase,
    ok: raw['ok'] === true,
    ...(typeof stopped === 'string' && stopReasons.has(stopped)
      ? { stopped: stopped as MachineBackupStopReason }
      : {}),
    // Only carried through when the run also says it succeeded: a snapshot id on a failed or
    // stopped run would make a machine look recoverable when nothing was ever committed. The one
    // exception is a failed run marked `incomplete`: it lost its shadow copy after committing.
    ...(snapshotId !== undefined && (raw['ok'] === true || raw['incomplete'] === true) ? { snapshotId } : {}),
    ...(positiveInt(raw['uploadedBytes']) !== undefined
      ? { uploadedBytes: positiveInt(raw['uploadedBytes']) as number }
      : {}),
    ...(positiveInt(raw['processedBytes']) !== undefined
      ? { processedBytes: positiveInt(raw['processedBytes']) as number }
      : {}),
    ...(positiveInt(raw['processedFiles']) !== undefined
      ? { processedFiles: positiveInt(raw['processedFiles']) as number }
      : {}),
    ...(raw['incomplete'] === true ? { incomplete: true } : {}),
    // The sample of paths that could not be read. Re-bounded on load rather than trusted: this file
    // is written by an older/newer build too, and the tooltip that renders it must not be handed an
    // unbounded array. Kept so the "N unreadable" hover still names files after a daemon restart
    // instead of degrading to "no path recorded".
    ...(Array.isArray(raw['unreadable'])
      ? {
          unreadable: (raw['unreadable'] as unknown[])
            .filter((p): p is string => typeof p === 'string' && p.length > 0)
            .slice(0, UNREADABLE_SAMPLE_LIMIT),
        }
      : {}),
    // Mount points left out of the snapshot (see `MachineBackupRun.skippedMounts`); re-bounded on load.
    ...(Array.isArray(raw['skippedMounts']) &&
    (raw['skippedMounts'] as unknown[]).some((p) => typeof p === 'string' && p.startsWith('/'))
      ? {
          skippedMounts: (raw['skippedMounts'] as unknown[])
            .filter((p): p is string => typeof p === 'string' && p.startsWith('/') && p.length <= 300)
            .slice(0, 16),
        }
      : {}),
    errors: positiveInt(raw['errors']) ?? 0,
    message: nonEmptyString(raw['message'], 512) ?? '',
  };
}

/** A non-negative integer count, or the default. Unlike `positiveInt`, zero is a legal answer. */
function countOrDefault(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 3650) {
    return fallback;
  }
  return value;
}
