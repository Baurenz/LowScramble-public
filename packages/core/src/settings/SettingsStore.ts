/**
 * Persistence for `global.json` (synced) and `device.json` (device-local).
 *
 * Responsibilities, in the order they matter:
 *
 * 1. **Never lose the file.** Every write is atomic (`writeFileAtomic`) and every mutation is
 *    serialised (`AsyncQueue`), so neither a crash nor two concurrent callers can leave a
 *    truncated or half-merged document.
 * 2. **Never crash on a bad file.** Loading repairs rather than throws; the repairs are logged and
 *    also exposed on {@link SettingsStore.repairs}. The one exception is a document from a *newer*
 *    schema, which is refused (see `migrations.ts`).
 * 3. **Never leak into the synced channel.** {@link assertGlobalIsSyncSafe} runs on the actual
 *    object about to be serialised, on every single save.
 *
 * The store owns the in-memory copy; `get()`ters hand out **deep clones**, so a caller mutating
 * the object it got back cannot desynchronise memory from disk. Mutation goes exclusively through
 * `updateGlobal`/`updateDevice`/`update`.
 *
 * One process owns these files — the daemon. Same assumption as `EncryptedFileStore` (ADR-0003):
 * in-process serialisation is enough, no cross-process file lock.
 */

import { randomUUID } from 'node:crypto';
import { copyFile, readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { AsyncQueue, writeFileAtomic } from './atomicWrite.js';
import { assertGlobalIsSyncSafe } from './guards.js';
import {
  defaultDeviceSettings,
  defaultGlobalSettings,
  loadDeviceDocument,
  loadGlobalDocument,
  type MigrationReport,
} from './migrations.js';
import {
  CONFIG_FILE_MODE,
  configPaths,
  configRoot,
  ensureConfigRoot,
  type ConfigPaths,
} from './paths.js';
import {
  DEVICE_SETTINGS_SCHEMA_VERSION,
  GLOBAL_SETTINGS_SCHEMA_VERSION,
  type DeviceSettings,
  type GlobalSettings,
} from './types.js';

/** Where a repair/diagnostic goes. The daemon substitutes its own logger. */
export type SettingsLogger = (entry: {
  level: 'info' | 'warn';
  message: string;
}) => void;

const defaultLogger: SettingsLogger = ({ level, message }) => {
  if (level === 'warn') console.warn(`[settings] ${message}`);
  else console.info(`[settings] ${message}`);
};

export interface SettingsStoreOptions {
  /** Config root. Default {@link configRoot}. */
  root?: string;
  /** Clock, injectable for deterministic tests. */
  now?: () => Date;
  /** `os.hostname()` by default — seeds `deviceName` on first run. */
  hostname?: () => string;
  /** UUID source, injectable for deterministic tests. */
  newId?: () => string;
  logger?: SettingsLogger;
}

/** Deep clone via structuredClone — these documents are plain JSON, so it is exact and cheap. */
function clone<T>(value: T): T {
  return structuredClone(value);
}

export class SettingsStore {
  readonly paths: ConfigPaths;

  readonly #now: () => Date;
  readonly #hostname: () => string;
  readonly #newId: () => string;
  readonly #log: SettingsLogger;
  readonly #globalQueue = new AsyncQueue();
  readonly #deviceQueue = new AsyncQueue();

  #global: GlobalSettings;
  #device: DeviceSettings;
  #loaded = false;
  #repairs: string[] = [];

  constructor(options: SettingsStoreOptions = {}) {
    this.paths = configPaths(options.root ?? configRoot());
    this.#now = options.now ?? (() => new Date());
    this.#hostname = options.hostname ?? (() => hostname());
    this.#newId = options.newId ?? randomUUID;
    this.#log = options.logger ?? defaultLogger;
    const iso = this.#now().toISOString();
    this.#global = defaultGlobalSettings(iso);
    this.#device = defaultDeviceSettings({
      now: iso,
      hostname: this.#hostname(),
      newId: this.#newId,
    });
  }

  /** Construct + `load()` in one step. */
  static async open(options: SettingsStoreOptions = {}): Promise<SettingsStore> {
    const store = new SettingsStore(options);
    await store.load();
    return store;
  }

  get loaded(): boolean {
    return this.#loaded;
  }

  /** Everything the last `load()` had to repair. Empty on a healthy config. */
  get repairs(): readonly string[] {
    return this.#repairs;
  }

  /**
   * Read both documents from disk, migrating and repairing as needed.
   *
   * A missing file is a normal first run, not an error: the defaults are materialised in memory
   * and **written out immediately**, so that `deviceId` is stable from the very first launch
   * rather than being regenerated on every start until something else happens to save.
   */
  async load(): Promise<void> {
    await ensureConfigRoot(this.paths.root);
    const iso = this.#now().toISOString();

    const rawGlobal = await this.#readJson(this.paths.globalSettings, 'global.json');
    const globalResult = loadGlobalDocument(rawGlobal.value, { now: iso });

    const rawDevice = await this.#readJson(this.paths.deviceSettings, 'device.json');
    const deviceResult = loadDeviceDocument(rawDevice.value, {
      now: iso,
      hostname: this.#hostname(),
      newId: this.#newId,
      deviceId: this.#device.deviceId,
      // v1 folder pairs inherit the vault's v1 `mode`, which lives in the (already migrated)
      // global document — so the two loads are ordered, not independent.
      vaultDefaultMode: (vaultId) =>
        globalResult.doc.vaults.find((v) => v.id === vaultId)?.defaultMode,
      // Scopes which `vaultId` a v5+ folder's Scramble destination may reference — same ordering
      // reason as `vaultDefaultMode` above.
      validVaultIds: new Set(globalResult.doc.vaults.map((v) => v.id)),
    });

    this.#global = globalResult.doc;
    this.#device = deviceResult.doc;
    this.#loaded = true;
    this.#repairs = [
      ...rawGlobal.repairs,
      ...globalResult.report.repairs,
      ...rawDevice.repairs,
      ...deviceResult.report.repairs,
    ];
    for (const repair of this.#repairs) this.#log({ level: 'warn', message: `repaired: ${repair}` });

    if (rawGlobal.missing || shouldRewrite(globalResult.report)) {
      await this.#writeGlobal(this.#global);
      this.#log({
        level: 'info',
        message: rawGlobal.missing
          ? 'created global.json'
          : `upgraded global.json to schema v${GLOBAL_SETTINGS_SCHEMA_VERSION}`,
      });
    }
    if (rawDevice.missing || shouldRewrite(deviceResult.report)) {
      // A genuine schema upgrade (not merely a field repair) is a ONE-WAY write: a build that only
      // understands the old schema throws SettingsSchemaTooNewError on the result and refuses to
      // start (`loadDeviceDocument`, above). `device.json.bak-20260821-033636` on this exact machine
      // is evidence someone has already wanted this back by hand; nothing before this line ever
      // created one. Copied BEFORE the write, from the file actually on disk — not re-serialised
      // from the migrated document, which would defeat the point of a rollback copy.
      if (!rawDevice.missing && deviceResult.report.foundVersion !== undefined && deviceResult.report.migrated) {
        const stamp = backupStamp(this.#now());
        const backupPath = `${this.paths.deviceSettings}.bak-${stamp}`;
        try {
          await copyFile(this.paths.deviceSettings, backupPath);
          this.#log({ level: 'info', message: `backed up device.json to ${backupPath} before the schema upgrade` });
        } catch (err) {
          // A failed backup must not block the upgrade — the migrated document is already correct
          // in memory, and refusing to persist it over a backup-copy failure would leave the daemon
          // stuck re-attempting (and re-failing) the same backup on every subsequent load.
          this.#log({
            level: 'warn',
            message: `could not back up device.json before the schema upgrade: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      await this.#writeDevice(this.#device);
      this.#log({
        level: 'info',
        message: rawDevice.missing
          ? 'created device.json'
          : `upgraded device.json to schema v${DEVICE_SETTINGS_SCHEMA_VERSION}`,
      });
    }
  }

  /** Deep copy of the synced settings. Mutating it has no effect; use {@link updateGlobal}. */
  global(): GlobalSettings {
    return clone(this.#global);
  }

  /** Deep copy of the device settings. */
  device(): DeviceSettings {
    return clone(this.#device);
  }

  get deviceId(): string {
    return this.#device.deviceId;
  }

  /**
   * Read-modify-write the synced settings under the write lock.
   *
   * The mutator receives a private draft; return nothing (mutate in place) or return a replacement
   * document. `updatedAt` is stamped automatically. The sync-safety guard runs on the result.
   */
  async updateGlobal(
    mutate: (draft: GlobalSettings) => void | GlobalSettings | Promise<void | GlobalSettings>,
  ): Promise<GlobalSettings> {
    return this.#globalQueue.run(async () => {
      const draft = clone(this.#global);
      const returned = await mutate(draft);
      const next = returned ?? draft;
      next.schemaVersion = GLOBAL_SETTINGS_SCHEMA_VERSION;
      next.updatedAt = this.#now().toISOString();
      assertGlobalIsSyncSafe(next);
      // Persist BEFORE swapping the in-memory copy: if the write fails, memory must not silently
      // run ahead of disk (the next successful save would then include the rejected change).
      await this.#writeGlobal(next);
      this.#global = next;
      return clone(next);
    });
  }

  /** Read-modify-write the device settings under the write lock. */
  async updateDevice(
    mutate: (draft: DeviceSettings) => void | DeviceSettings | Promise<void | DeviceSettings>,
  ): Promise<DeviceSettings> {
    return this.#deviceQueue.run(async () => {
      const draft = clone(this.#device);
      const returned = await mutate(draft);
      const next = returned ?? draft;
      next.schemaVersion = DEVICE_SETTINGS_SCHEMA_VERSION;
      next.updatedAt = this.#now().toISOString();
      await this.#writeDevice(next);
      this.#device = next;
      return clone(next);
    });
  }

  /**
   * Mutate both documents.
   *
   * There is no way to make two file writes atomic with respect to each other, so the ORDER is the
   * contract, and callers must pick it deliberately:
   *
   *  - **Adding** a vault: `global` first (the definition), then `device` (the local paths). A
   *    crash in between leaves a vault with no folder pairs — inert and fixable in the GUI.
   *  - **Removing** a vault: `device` first, then `global`. A crash in between leaves a vault with
   *    no folder pairs, i.e. the same benign state.
   *
   * Never the other way round: a `device.json` referencing a vault id that `global.json` does not
   * define is a pair the GUI cannot show and the engine cannot key.
   */
  async update(
    mutate: (drafts: { global: GlobalSettings; device: DeviceSettings }) => void | Promise<void>,
    options: { order?: 'global-first' | 'device-first' } = {},
  ): Promise<{ global: GlobalSettings; device: DeviceSettings }> {
    return this.#globalQueue.run(async () =>
      this.#deviceQueue.run(async () => {
        const drafts = { global: clone(this.#global), device: clone(this.#device) };
        await mutate(drafts);
        const iso = this.#now().toISOString();
        drafts.global.schemaVersion = GLOBAL_SETTINGS_SCHEMA_VERSION;
        drafts.global.updatedAt = iso;
        drafts.device.schemaVersion = DEVICE_SETTINGS_SCHEMA_VERSION;
        drafts.device.updatedAt = iso;
        assertGlobalIsSyncSafe(drafts.global);

        // Validate BOTH before writing EITHER, so a rejected global document can never leave a
        // device.json that has already been changed to match it.
        if ((options.order ?? 'global-first') === 'global-first') {
          await this.#writeGlobal(drafts.global);
          this.#global = drafts.global;
          await this.#writeDevice(drafts.device);
          this.#device = drafts.device;
        } else {
          await this.#writeDevice(drafts.device);
          this.#device = drafts.device;
          await this.#writeGlobal(drafts.global);
          this.#global = drafts.global;
        }
        return { global: clone(drafts.global), device: clone(drafts.device) };
      }),
    );
  }

  /** Wait for all queued writes to finish — call before process exit. */
  async flush(): Promise<void> {
    await this.#globalQueue.drain();
    await this.#deviceQueue.drain();
  }

  /** The ONLY place `global.json` is written — so the guard cannot be bypassed by a new caller. */
  async #writeGlobal(doc: GlobalSettings): Promise<void> {
    assertGlobalIsSyncSafe(doc);
    await writeFileAtomic(this.paths.globalSettings, serialise(doc), { mode: CONFIG_FILE_MODE });
  }

  async #writeDevice(doc: DeviceSettings): Promise<void> {
    await writeFileAtomic(this.paths.deviceSettings, serialise(doc), { mode: CONFIG_FILE_MODE });
  }

  async #readJson(
    path: string,
    label: string,
  ): Promise<{ value: unknown; missing: boolean; repairs: string[] }> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { value: undefined, missing: true, repairs: [] };
      }
      throw err;
    }
    if (text.trim().length === 0) {
      // The classic torn-write symptom. Atomic writes make it impossible going forward, but a file
      // written by an older build (or a filesystem that lost the rename) can still look like this.
      return {
        value: undefined,
        missing: false,
        repairs: [`${label} was empty; rebuilt from defaults.`],
      };
    }
    try {
      return { value: JSON.parse(text) as unknown, missing: false, repairs: [] };
    } catch (err) {
      return {
        value: undefined,
        missing: false,
        repairs: [`${label} was not valid JSON (${(err as Error).message}); rebuilt from defaults.`],
      };
    }
  }
}

function serialise(doc: unknown): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** `YYYYMMDD-HHMMSS`, local time — matches the existing `device.json.bak-20260821-033636` on disk. */
function backupStamp(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return (
    `${String(now.getFullYear())}${p(now.getMonth() + 1)}${p(now.getDate())}-` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  );
}

/** Persist immediately after load when the document on disk is not what we would write today. */
function shouldRewrite(report: MigrationReport): boolean {
  return report.migrated || report.repairs.length > 0;
}
