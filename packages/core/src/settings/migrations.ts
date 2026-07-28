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
}

export function defaultDeviceSettings(ctx: DeviceLoadContext): DeviceSettings {
  const newId = ctx.newId ?? randomUUID;
  return {
    schemaVersion: DEVICE_SETTINGS_SCHEMA_VERSION,
    deviceId: ctx.deviceId ?? newId(),
    deviceName: ctx.hostname,
    folderPairs: {},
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

  // v1: `folderMappings`. v2: `folderPairs`.
  const rawPairs = version < 2 ? (raw['folderMappings'] ?? raw['folderPairs']) : raw['folderPairs'];
  const folderPairs: Record<string, FolderPair[]> = {};
  if (isRecord(rawPairs)) {
    for (const [vaultId, list] of Object.entries(rawPairs)) {
      // Same reasoning as the vault id in global.json — and a key that is not a safe path segment
      // can never match a vault that survived `loadGlobalDocument`, so nothing usable is lost.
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
      const inheritedMode = ctx.vaultDefaultMode?.(vaultId);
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

  const doc: DeviceSettings = {
    schemaVersion: DEVICE_SETTINGS_SCHEMA_VERSION,
    deviceId: deviceId ?? ctx.deviceId ?? newId(),
    deviceName: deviceName ?? ctx.hostname,
    folderPairs,
    ...(bandwidthKiBps !== undefined ? { bandwidthKiBps } : {}),
    ...(ceiling !== undefined ? { quotaCeilingFraction: ceiling } : {}),
    autoSyncEnabled:
      typeof raw['autoSyncEnabled'] === 'boolean' ? raw['autoSyncEnabled'] : true,
    launchAtLogin: typeof raw['launchAtLogin'] === 'boolean' ? raw['launchAtLogin'] : false,
    ...(rclonePath !== undefined ? { rclonePath } : {}),
    ...(scrambleCliPath !== undefined ? { scrambleCliPath } : {}),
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
