/**
 * CRUD for {@link DirectTarget}s and their {@link DirectFolderPair}s.
 *
 * Deliberately much smaller than `VaultManager`: a direct target has no crypto/keying unit (see
 * `types.ts`), so there is no lock/unlock, no SecretStore, and no `GlobalSettings` half — everything
 * here lives in `DeviceSettings` only, touched exclusively through `SettingsStore.updateDevice()`.
 *
 * **Local-path overlap is now checked GLOBALLY**, across every folder on the device regardless of
 * whether its other destinations are direct targets or Scramble vaults (`assertFoldersDoNotNest`).
 * That widened scope is not optional bookkeeping: every destination created here defaults to
 * `mode: 'backup'`, but a folder is a single `localPath` shared by every destination it has, and a
 * DIFFERENT destination of the SAME folder — including a two-way (`mode: 'sync'`) direct
 * destination, which keeps a persisted bisync baseline — can very much keep state that nesting would
 * corrupt. `assertFolderIsCoherent` (endpoint distinctness + at-most-one-two-way, ADR-0005) is
 * enforced on every add/update for exactly that reason.
 */

import { randomUUID } from 'node:crypto';
import type { SettingsStore } from '../settings/SettingsStore.js';
import { assertFolderIsCoherent, assertFoldersDoNotNest } from '../folders/validation.js';
import { effectiveExcludes, isDirect, type DirectDestination, type SyncFolder } from '../folders/types.js';
import {
  localPathsEqual,
  nodeLocalPathProbe,
  normaliseExcludes,
  normaliseLocalPath,
  normaliseRemoteSubpath,
  remotePathsOverlap,
  resolveLocalDirectory,
  VaultValidationError,
  type LocalPathProbe,
} from '../vaults/validation.js';
import type { VaultMode } from '../vaults/types.js';
import type { DirectFolderPair, DirectSyncResult, DirectTarget } from './types.js';
import { validateDirectPairEvents, type DirectPairEvents } from './events/config.js';

export class DirectTargetNotFoundError extends Error {
  readonly targetId: string;
  constructor(targetId: string) {
    super(`No direct target with id ${JSON.stringify(targetId)} on this device.`);
    this.name = 'DirectTargetNotFoundError';
    this.targetId = targetId;
  }
}

export class DirectFolderPairNotFoundError extends Error {
  readonly targetId: string;
  readonly pairId: string;
  constructor(targetId: string, pairId: string) {
    super(`Direct target ${targetId} has no folder pair ${JSON.stringify(pairId)}.`);
    this.name = 'DirectFolderPairNotFoundError';
    this.targetId = targetId;
    this.pairId = pairId;
  }
}

export interface DirectTargetCreateOptions {
  displayName: string;
  host: string;
  sshUser: string;
  port?: number;
  sshKeyPath: string;
  knownHostsFile?: string;
  /** Omit for the SFTP session's own root. */
  defaultRemoteBasePath?: string;
  /** Files in flight at once. Omit for rclone's default — see `DirectTarget.transfers`. */
  transfers?: number;
  /** See `DirectTarget.localMirrorUnc`. */
  localMirrorUnc?: string;
}

export interface DirectTargetUpdatePatch {
  displayName?: string;
  host?: string;
  sshUser?: string;
  port?: number | null;
  sshKeyPath?: string;
  knownHostsFile?: string | null;
  defaultRemoteBasePath?: string;
  /** `null` clears it back to rclone's default. */
  transfers?: number | null;
  /** `null` clears it. See `DirectTarget.localMirrorUnc`. */
  localMirrorUnc?: string | null;
}

export interface DirectFolderAddOptions {
  targetId: string;
  localPath: string;
  /** Omit to derive from the local folder's basename, same convention as `Vault` folder pairs. */
  remoteSubpath?: string;
  /** Omit for `'backup'` (one-way) — the only mode a direct pair supported before two-way SFTP. */
  mode?: VaultMode;
  excludes?: string[];
  enabled?: boolean;
}

export interface DirectFolderUpdatePatch {
  enabled?: boolean;
  excludes?: string[];
  remoteSubpath?: string;
  mode?: VaultMode;
  /**
   * Event-triggered sync config. Validated strictly here (`validateDirectPairEvents`); typed
   * `unknown` because the control API hands it over unparsed. `null` removes the block.
   */
  events?: unknown;
}

export type DirectManagerEvent =
  | { type: 'target-created'; target: DirectTarget }
  | { type: 'target-updated'; target: DirectTarget }
  | { type: 'target-removed'; targetId: string }
  | { type: 'folder-added'; targetId: string; pair: DirectFolderPair }
  | { type: 'folder-updated'; targetId: string; pair: DirectFolderPair }
  | { type: 'folder-removed'; targetId: string; pairId: string };

export type DirectManagerListener = (event: DirectManagerEvent) => void;

export interface DirectTargetManagerOptions {
  settings: SettingsStore;
  probe?: LocalPathProbe;
  configDir?: string;
  now?: () => Date;
  newId?: () => string;
}

export class DirectTargetManager {
  readonly #settings: SettingsStore;
  readonly #probe: LocalPathProbe;
  readonly #configDir: string;
  readonly #now: () => Date;
  readonly #newId: () => string;
  readonly #listeners = new Set<DirectManagerListener>();

  constructor(options: DirectTargetManagerOptions) {
    this.#settings = options.settings;
    this.#probe = options.probe ?? nodeLocalPathProbe;
    this.#configDir = options.configDir ?? options.settings.paths.root;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? randomUUID;
  }

  on(listener: DirectManagerListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event: DirectManagerEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must never take down a settings write that already succeeded.
      }
    }
  }

  // ── reads ──────────────────────────────────────────────────────────────────────────────────

  list(): DirectTarget[] {
    return this.#settings.device().directTargets;
  }

  get(id: string): DirectTarget | undefined {
    return this.#settings.device().directTargets.find((t) => t.id === id);
  }

  require(id: string): DirectTarget {
    const target = this.get(id);
    if (target === undefined) throw new DirectTargetNotFoundError(id);
    return target;
  }

  listFolders(targetId: string): DirectFolderPair[] {
    this.require(targetId);
    return directDestinationsFor(this.#settings.device().folders, targetId).map(({ folder, dest }) =>
      projectDirectFolderPair(folder, dest),
    );
  }

  /** Every configured pair across every target, for building a whole-device status view. */
  listAllFolders(): DirectFolderPair[] {
    const device = this.#settings.device();
    return device.directTargets.flatMap((t) =>
      directDestinationsFor(device.folders, t.id).map(({ folder, dest }) => projectDirectFolderPair(folder, dest)),
    );
  }

  getFolder(targetId: string, pairId: string): DirectFolderPair | undefined {
    return this.listFolders(targetId).find((p) => p.id === pairId);
  }

  // ── target lifecycle ───────────────────────────────────────────────────────────────────────

  async createTarget(input: DirectTargetCreateOptions): Promise<DirectTarget> {
    const displayName = nonEmpty(input.displayName, 'displayName', 128);
    const host = nonEmpty(input.host, 'host', 256);
    const sshUser = nonEmpty(input.sshUser, 'sshUser', 128);
    if (input.port !== undefined && (!Number.isInteger(input.port) || input.port <= 0 || input.port > 65535)) {
      throw new VaultValidationError('port', 'Port must be an integer between 1 and 65535.');
    }
    const sshKeyPath = normaliseLocalPath(input.sshKeyPath, 'sshKeyPath');
    const knownHostsFile =
      input.knownHostsFile !== undefined
        ? normaliseLocalPath(input.knownHostsFile, 'knownHostsFile')
        : undefined;
    const defaultRemoteBasePath = normaliseRemoteSubpath(
      input.defaultRemoteBasePath ?? '',
      'defaultRemoteBasePath',
    );
    assertTransfers(input.transfers);
    assertLocalMirrorUnc(input.localMirrorUnc);

    const existing = this.#settings.device().directTargets;
    if (existing.some((t) => t.displayName.toLowerCase() === displayName.toLowerCase())) {
      throw new VaultValidationError(
        'displayName',
        `A direct target named ${JSON.stringify(displayName)} already exists.`,
      );
    }

    const now = this.#now().toISOString();
    const target: DirectTarget = {
      id: this.#newId(),
      displayName,
      host,
      sshUser,
      ...(input.port !== undefined ? { port: input.port } : {}),
      sshKeyPath,
      ...(knownHostsFile !== undefined ? { knownHostsFile } : {}),
      defaultRemoteBasePath,
      ...(input.transfers !== undefined ? { transfers: input.transfers } : {}),
      ...(input.localMirrorUnc !== undefined ? { localMirrorUnc: input.localMirrorUnc } : {}),
      createdAt: now,
      updatedAt: now,
    };

    await this.#settings.updateDevice((draft) => {
      draft.directTargets.push(target);
    });

    this.#emit({ type: 'target-created', target });
    return target;
  }

  async updateTarget(id: string, patch: DirectTargetUpdatePatch): Promise<DirectTarget> {
    this.require(id);

    const displayName = patch.displayName !== undefined ? nonEmpty(patch.displayName, 'displayName', 128) : undefined;
    if (displayName !== undefined) {
      const clash = this.#settings
        .device()
        .directTargets.find((t) => t.id !== id && t.displayName.toLowerCase() === displayName.toLowerCase());
      if (clash !== undefined) {
        throw new VaultValidationError(
          'displayName',
          `A direct target named ${JSON.stringify(displayName)} already exists.`,
        );
      }
    }
    const host = patch.host !== undefined ? nonEmpty(patch.host, 'host', 256) : undefined;
    const sshUser = patch.sshUser !== undefined ? nonEmpty(patch.sshUser, 'sshUser', 128) : undefined;
    if (
      patch.port !== undefined &&
      patch.port !== null &&
      (!Number.isInteger(patch.port) || patch.port <= 0 || patch.port > 65535)
    ) {
      throw new VaultValidationError('port', 'Port must be an integer between 1 and 65535.');
    }
    const sshKeyPath = patch.sshKeyPath !== undefined ? normaliseLocalPath(patch.sshKeyPath, 'sshKeyPath') : undefined;
    const knownHostsFile =
      patch.knownHostsFile !== undefined && patch.knownHostsFile !== null
        ? normaliseLocalPath(patch.knownHostsFile, 'knownHostsFile')
        : undefined;
    const defaultRemoteBasePath =
      patch.defaultRemoteBasePath !== undefined
        ? normaliseRemoteSubpath(patch.defaultRemoteBasePath, 'defaultRemoteBasePath')
        : undefined;
    if (patch.transfers !== null) assertTransfers(patch.transfers);
    if (patch.localMirrorUnc !== null) assertLocalMirrorUnc(patch.localMirrorUnc);

    await this.#settings.updateDevice((draft) => {
      const target = draft.directTargets.find((t) => t.id === id);
      if (target === undefined) throw new DirectTargetNotFoundError(id);
      if (displayName !== undefined) target.displayName = displayName;
      if (host !== undefined) target.host = host;
      if (sshUser !== undefined) target.sshUser = sshUser;
      if (patch.port === null) delete target.port;
      else if (patch.port !== undefined) target.port = patch.port;
      if (sshKeyPath !== undefined) target.sshKeyPath = sshKeyPath;
      if (patch.knownHostsFile === null) delete target.knownHostsFile;
      else if (knownHostsFile !== undefined) target.knownHostsFile = knownHostsFile;
      if (defaultRemoteBasePath !== undefined) target.defaultRemoteBasePath = defaultRemoteBasePath;
      if (patch.transfers === null) delete target.transfers;
      else if (patch.transfers !== undefined) target.transfers = patch.transfers;
      if (patch.localMirrorUnc === null) delete target.localMirrorUnc;
      else if (patch.localMirrorUnc !== undefined) target.localMirrorUnc = patch.localMirrorUnc;
      target.updatedAt = this.#now().toISOString();
    });

    const target = this.require(id);
    this.#emit({ type: 'target-updated', target });
    return target;
  }

  /** Remove a target and every folder pair mapped to it. Touches nothing remote or local. */
  async removeTarget(id: string): Promise<void> {
    this.require(id);
    await this.#settings.updateDevice((draft) => {
      // Same rule as VaultManager.remove(): a folder left with no destinations is removed
      // entirely — a folder IS its destinations.
      draft.folders = draft.folders
        .map((f) => ({ ...f, destinations: f.destinations.filter((d) => !(isDirect(d) && d.targetId === id)) }))
        .filter((f) => f.destinations.length > 0);
      // Another pair's hint/after-change config may point at this target: drop exactly that part
      // (narrower than a reload, which drops a block with a dangling reference whole), so nothing
      // dangles and the rest of the pair's event config survives.
      for (const dest of draft.folders.flatMap((f) => f.destinations)) {
        if (!isDirect(dest) || dest.events === undefined) continue;
        if (dest.events.hints?.targetId === id) delete dest.events.hints;
        if (dest.events.afterChange?.targetId === id) delete dest.events.afterChange;
        if (Object.keys(dest.events).length === 0) delete dest.events;
      }
      draft.directTargets = draft.directTargets.filter((t) => t.id !== id);
    });
    this.#emit({ type: 'target-removed', targetId: id });
  }

  // ── folder pairs ───────────────────────────────────────────────────────────────────────────

  async addFolder(input: DirectFolderAddOptions): Promise<DirectFolderPair> {
    const target = this.require(input.targetId);

    const resolved = await resolveLocalDirectory(input.localPath, {
      probe: this.#probe,
      configDir: this.#configDir,
    });
    // An omitted subpath lands UNDER the target's base folder, which is what
    // `defaultRemoteBasePath` says it is for. Falling back to the bare basename put such a pair at
    // the SSH session's own root instead — invisible in the GUI (which pre-fills the field) but
    // wrong for every CLI/control-API caller that omits it.
    const remoteSubpath = normaliseRemoteSubpath(
      input.remoteSubpath ?? joinRemoteSubpath(target.defaultRemoteBasePath, basenameSlug(resolved.path)),
    );

    const device = this.#settings.device();
    const existingFolder = device.folders.find((f) => localPathsEqual(f.localPath, resolved.path));
    if (existingFolder === undefined) {
      await assertFoldersDoNotNest(device.folders, resolved.realPath, this.#probe);
    }
    this.#assertRemoteSubpathIsFree(target.id, remoteSubpath, undefined);

    const dest: DirectDestination = {
      kind: 'direct',
      id: this.#newId(),
      targetId: target.id,
      remoteSubpath,
      // Defaults to one-way; a caller may opt a pair into two-way SFTP explicitly (gated on live
      // verification of modtime reliability for that target — see the module docs).
      mode: input.mode ?? 'backup',
      enabled: input.enabled ?? true,
      excludes: normaliseExcludes(input.excludes),
    };

    const folderId = existingFolder?.id ?? this.#newId();
    const nowIso = this.#now().toISOString();
    const candidate: SyncFolder = {
      id: folderId,
      displayName: existingFolder?.displayName ?? basenameSlug(resolved.path),
      localPath: resolved.path,
      excludes: existingFolder?.excludes ?? [],
      enabled: existingFolder?.enabled ?? true,
      destinations: [...(existingFolder?.destinations ?? []), dest],
      createdAt: existingFolder?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(existingFolder?.uploadPriority !== undefined
        ? { uploadPriority: existingFolder.uploadPriority }
        : {}),
    };
    // Endpoint distinctness AND at-most-one-two-way (ADR-0005) — see the module doc.
    assertFolderIsCoherent(candidate);

    await this.#settings.updateDevice((draft) => {
      const idx = draft.folders.findIndex((f) => f.id === folderId);
      if (idx >= 0) draft.folders[idx] = structuredClone(candidate);
      else draft.folders.push(structuredClone(candidate));
    });

    const pair = projectDirectFolderPair(candidate, dest);
    this.#emit({ type: 'folder-added', targetId: target.id, pair });
    return pair;
  }

  async updateFolder(
    targetId: string,
    pairId: string,
    patch: DirectFolderUpdatePatch,
  ): Promise<DirectFolderPair> {
    this.require(targetId);
    const current = this.getFolder(targetId, pairId);
    if (current === undefined) throw new DirectFolderPairNotFoundError(targetId, pairId);

    const remoteSubpath =
      patch.remoteSubpath !== undefined ? normaliseRemoteSubpath(patch.remoteSubpath) : undefined;
    if (remoteSubpath !== undefined && remoteSubpath !== current.remoteSubpath) {
      this.#assertRemoteSubpathIsFree(targetId, remoteSubpath, pairId);
    }
    const excludes = patch.excludes !== undefined ? normaliseExcludes(patch.excludes) : undefined;
    const mode = patch.mode;
    const events: DirectPairEvents | null | undefined =
      patch.events === undefined || patch.events === null
        ? patch.events
        : this.#validateEvents(patch.events);

    let updated: DirectFolderPair | undefined;
    await this.#settings.updateDevice((draft) => {
      const folder = draft.folders.find((f) =>
        f.destinations.some((d) => isDirect(d) && d.targetId === targetId && d.id === pairId),
      );
      const dest = folder?.destinations.find(
        (d): d is DirectDestination => isDirect(d) && d.targetId === targetId && d.id === pairId,
      );
      if (folder === undefined || dest === undefined) {
        throw new DirectFolderPairNotFoundError(targetId, pairId);
      }

      if (remoteSubpath !== undefined && remoteSubpath !== dest.remoteSubpath) {
        assertFolderIsCoherent({
          ...folder,
          destinations: folder.destinations.map((d) => (d === dest ? { ...d, remoteSubpath } : d)),
        });
      }
      if (mode !== undefined && mode !== dest.mode) {
        assertFolderIsCoherent({
          ...folder,
          destinations: folder.destinations.map((d) => (d === dest ? { ...d, mode } : d)),
        });
      }

      if (mode !== undefined) dest.mode = mode;
      if (patch.enabled !== undefined) dest.enabled = patch.enabled;
      if (excludes !== undefined) dest.excludes = excludes;
      if (remoteSubpath !== undefined) dest.remoteSubpath = remoteSubpath;
      if (events === null) delete dest.events;
      else if (events !== undefined) dest.events = events;
      folder.updatedAt = this.#now().toISOString();
      updated = projectDirectFolderPair(folder, dest);
    });

    if (updated === undefined) throw new DirectFolderPairNotFoundError(targetId, pairId);
    this.#emit({ type: 'folder-updated', targetId, pair: updated });
    return updated;
  }

  async removeFolder(targetId: string, pairId: string): Promise<void> {
    this.require(targetId);
    let found = false;
    await this.#settings.updateDevice((draft) => {
      const idx = draft.folders.findIndex((f) =>
        f.destinations.some((d) => isDirect(d) && d.targetId === targetId && d.id === pairId),
      );
      if (idx < 0) return;
      const folder = draft.folders[idx];
      if (folder === undefined) return;
      const next = folder.destinations.filter((d) => !(isDirect(d) && d.targetId === targetId && d.id === pairId));
      found = next.length !== folder.destinations.length;
      if (!found) return;
      if (next.length > 0) {
        folder.destinations = next;
        folder.updatedAt = this.#now().toISOString();
      } else {
        draft.folders.splice(idx, 1);
      }
    });
    if (!found) throw new DirectFolderPairNotFoundError(targetId, pairId);
    this.#emit({ type: 'folder-removed', targetId, pairId });
  }

  /**
   * Record the outcome of a sync run. Called by the daemon after every finished job — the only
   * writer of `lastSyncedAt`/`lastResult`. `lastSyncedAt` only advances on a genuine success, so a
   * failed run never makes a stale pair look freshly synced.
   */
  async recordSyncResult(
    targetId: string,
    pairId: string,
    result: DirectSyncResult,
  ): Promise<void> {
    await this.#settings.updateDevice((draft) => {
      const dest = draft.folders
        .flatMap((f) => f.destinations)
        .find((d): d is DirectDestination => isDirect(d) && d.targetId === targetId && d.id === pairId);
      if (dest === undefined) return; // pair removed mid-run — nothing to record onto
      dest.lastResult = {
        at: result.at,
        ok: result.ok,
        summary: result.message,
        ...(result.cancelled === true ? { cancelled: true } : {}),
      };
      if (result.ok) dest.lastSyncedAt = result.at;
    });
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────

  /**
   * Strict `events` validation plus the one check only this manager can make: a target used for
   * hints or the after-change hook must have a pinned known_hosts file, because those paths run
   * OpenSSH with `StrictHostKeyChecking=yes` and nothing else would verify the host.
   */
  #validateEvents(raw: unknown): DirectPairEvents {
    const targets = this.#settings.device().directTargets;
    const events = validateDirectPairEvents(raw, { targetExists: (id) => targets.some((t) => t.id === id) });
    for (const [field, ref] of [
      ['events.hints.targetId', events.hints?.targetId],
      ['events.afterChange.targetId', events.afterChange?.targetId],
    ] as const) {
      if (ref === undefined) continue;
      const target = targets.find((t) => t.id === ref);
      if (target?.knownHostsFile === undefined) {
        throw new VaultValidationError(
          field,
          `${field}: that target has no pinned known_hosts file, so its host key cannot be verified.`,
        );
      }
    }
    return events;
  }

  /**
   * Reject a remote subpath already used by another of THIS TARGET's destinations, on any folder.
   *
   * Mirrors `VaultManager.#assertRemoteSubpathIsFree`: local-path nesting is checked globally now
   * (`assertFoldersDoNotNest`), this stays target-scoped because it is about the target's own
   * remote tree.
   */
  #assertRemoteSubpathIsFree(targetId: string, candidate: string, ignoreDestId: string | undefined): void {
    for (const folder of this.#settings.device().folders) {
      for (const dest of folder.destinations) {
        if (!isDirect(dest) || dest.targetId !== targetId || dest.id === ignoreDestId) continue;
        if (remotePathsOverlap(candidate, dest.remoteSubpath)) {
          throw new VaultValidationError(
            'remoteSubpath',
            `Remote subpath ${JSON.stringify(candidate || '<target root>')} overlaps the folder ` +
              `already mapped to ${JSON.stringify(dest.remoteSubpath || '<target root>')} on this target.`,
          );
        }
      }
    }
  }
}

/** Every (folder, destination) pair where the destination is a direct destination of `targetId`. */
function directDestinationsFor(
  folders: readonly SyncFolder[],
  targetId: string,
): { folder: SyncFolder; dest: DirectDestination }[] {
  const out: { folder: SyncFolder; dest: DirectDestination }[] = [];
  for (const folder of folders) {
    for (const dest of folder.destinations) {
      if (isDirect(dest) && dest.targetId === targetId) out.push({ folder, dest });
    }
  }
  return out;
}

/** Project one (folder, destination) onto the public `DirectFolderPair` shape. */
function projectDirectFolderPair(folder: SyncFolder, dest: DirectDestination): DirectFolderPair {
  return {
    id: dest.id,
    targetId: dest.targetId,
    localPath: folder.localPath,
    remoteSubpath: dest.remoteSubpath,
    mode: dest.mode,
    enabled: folder.enabled && dest.enabled,
    excludes: effectiveExcludes(folder, dest),
    ...(dest.lastSyncedAt !== undefined ? { lastSyncedAt: dest.lastSyncedAt } : {}),
    ...(dest.events !== undefined ? { events: structuredClone(dest.events) } : {}),
    ...(dest.lastResult !== undefined
      ? {
          lastResult: {
            at: dest.lastResult.at,
            ok: dest.lastResult.ok,
            message: dest.lastResult.summary,
            ...(dest.lastResult.cancelled === true ? { cancelled: true } : {}),
          },
        }
      : {}),
  };
}

function nonEmpty(value: string, field: string, maxLength: number): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length === 0) throw new VaultValidationError(field, `${field} is required.`);
  if (trimmed.length > maxLength) throw new VaultValidationError(field, `${field} is too long.`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new VaultValidationError(field, `${field} cannot contain control characters.`);
  }
  return trimmed;
}

/** Default remote subpath for a newly added folder pair: the local basename, lightly sanitised. */
function basenameSlug(localPath: string): string {
  const base = localPath.split(/[\\/]/).filter(Boolean).pop() ?? 'folder';
  return base.replace(/[:,\0]/g, '-');
}

/**
 * A transfer count must be a small positive integer. Bounded low as well as high: the whole reason
 * this field exists is that a destination can be made SLOWER by more parallelism.
 */
function assertTransfers(value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 1 || value > 32) {
    throw new VaultValidationError('transfers', 'transfers must be an integer between 1 and 32.');
  }
}

/**
 * A Windows UNC prefix, `\\server\share`, no trailing slash. Rejected rather than normalised —
 * this string is later concatenated with a remote subpath and handed to `shell.openPath` on the
 * desktop side, so accepting something that merely *looks* plausible and silently reshaping it
 * would make a later open-in-Explorer failure much harder to trace back to what was typed here.
 */
function assertLocalMirrorUnc(value: string | undefined): void {
  if (value === undefined) return;
  if (!/^\\\\[^\\]+\\[^\\]+$/.test(value)) {
    throw new VaultValidationError(
      'localMirrorUnc',
      'Must look like \\\\server\\share (a UNC path, no trailing slash).',
    );
  }
}

/** Join a target's base folder with a subpath, tolerating an empty base (the session root). */
function joinRemoteSubpath(base: string, subpath: string): string {
  return base === '' ? subpath : `${base}/${subpath}`;
}
