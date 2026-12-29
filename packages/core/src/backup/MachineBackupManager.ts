/**
 * CRUD for {@link MachineBackup}s — the configuration half of machine restore points.
 *
 * Shaped exactly like `DirectTargetManager`, and small for the same reason: a machine backup has no
 * crypto/keying unit of ours (restic owns its own encryption), so there is no lock/unlock, no
 * `SecretStore` and no `GlobalSettings` half. Everything lives in `DeviceSettings` only, written
 * exclusively through `SettingsStore.updateDevice()`.
 *
 * The repository itself is never touched here: creating, initialising, listing or deleting a restic
 * repo is the daemon's job, and it costs network. In particular {@link MachineBackupManager.remove}
 * removes the *configuration* and leaves the repository intact — deleting a machine from the GUI
 * must not silently destroy the only thing that can bring that machine back.
 */

import { randomUUID } from 'node:crypto';
import type { SettingsStore } from '../settings/SettingsStore.js';
import {
  DEFAULT_DAILY_BUDGET_BYTES,
  DEFAULT_RESERVE_BYTES,
  DEFAULT_RETENTION,
  MIN_DAILY_BUDGET_BYTES,
  MIN_RESERVE_BYTES,
  MAX_BURST_WINDOW_MINUTES,
  MachineBackupError,
  defaultRepoPathFor,
  normaliseRepoPath,
  normaliseSourcePath,
  pathIsWithin,
  sourcePathsOverlap,
  type BackupRetention,
  type MachineBackup,
  type MachineBackupExecutor,
  type MachineBackupRun,
  type MachineRetentionOutcome,
  type MachineOs,
  type MachineWindowSpend,
} from './types.js';
import { normaliseExcludes } from '../vaults/validation.js';
import { DAMAGED_SNAPSHOT_LIMIT, isDamagedSnapshot, lostShadowCopy } from './shadowCopy.js';
import { appendProof, buildProof, type RestoreProof, type RestoreProofInput } from './proof.js';

export class MachineBackupNotFoundError extends Error {
  readonly machineId: string;
  constructor(machineId: string) {
    super(`No machine backup with id ${JSON.stringify(machineId)} on this device.`);
    this.name = 'MachineBackupNotFoundError';
    this.machineId = machineId;
  }
}

export interface MachineBackupCreateOptions {
  displayName: string;
  os: MachineOs;
  /** Omit to derive `machine-backups/<slug>` from the display name. */
  repoPath?: string;
  sourcePaths: string[];
  excludes?: string[];
  /** Default true. */
  enabled?: boolean;
  dailyBudgetBytes?: number;
  reserveBytes?: number;
  burstWindowMinutes?: number;
  burstReserveBytes?: number;
  retention?: BackupRetention;
  /** Default `{ kind: 'self' }` — every daemon backs up itself. */
  executor?: MachineBackupExecutor;
}

export interface MachineBackupUpdatePatch {
  displayName?: string;
  sourcePaths?: string[];
  excludes?: string[];
  /** The pause switch. */
  enabled?: boolean;
  dailyBudgetBytes?: number;
  reserveBytes?: number;
  burstWindowMinutes?: number;
  burstReserveBytes?: number;
  retention?: BackupRetention;
  executor?: MachineBackupExecutor;
}

export type MachineBackupEvent =
  | { type: 'machine-created'; machine: MachineBackup }
  | { type: 'machine-updated'; machine: MachineBackup }
  | { type: 'machine-removed'; machineId: string }
  | { type: 'run-recorded'; machineId: string; run: MachineBackupRun };

export type MachineBackupListener = (event: MachineBackupEvent) => void;

export interface MachineBackupManagerOptions {
  settings: SettingsStore;
  now?: () => Date;
  newId?: () => string;
}

export class MachineBackupManager {
  readonly #settings: SettingsStore;
  readonly #now: () => Date;
  readonly #newId: () => string;
  readonly #listeners = new Set<MachineBackupListener>();

  constructor(options: MachineBackupManagerOptions) {
    this.#settings = options.settings;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? randomUUID;
  }

  on(listener: MachineBackupListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event: MachineBackupEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must never take down a settings write that already succeeded.
      }
    }
  }

  // ── reads ──────────────────────────────────────────────────────────────────────────────────

  list(): MachineBackup[] {
    return this.#settings.device().machineBackups;
  }

  get(id: string): MachineBackup | undefined {
    return this.#settings.device().machineBackups.find((m) => m.id === id);
  }

  require(id: string): MachineBackup {
    const machine = this.get(id);
    if (machine === undefined) throw new MachineBackupNotFoundError(id);
    return machine;
  }

  /**
   * The one reading that decides red vs green.
   *
   * Deliberately **not** a byte percentage: until the first run completes restic has committed no
   * snapshot, so nothing at all can be restored however much is uploaded. A UI that showed 60 %
   * would be claiming partial protection that does not exist.
   */
  isRecoverable(id: string): boolean {
    return this.get(id)?.firstSnapshotAt !== undefined;
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────────────────────

  async create(input: MachineBackupCreateOptions): Promise<MachineBackup> {
    const displayName = nonEmpty(input.displayName, 'displayName', 128);
    const os = assertOs(input.os);
    const id = this.#newId();
    const repoPath = normaliseRepoPath(input.repoPath ?? defaultRepoPathFor(displayName, id));
    const sourcePaths = assertSourcePaths(input.sourcePaths);
    const executor = assertExecutor(input.executor ?? { kind: 'self' });
    const retention = assertRetention(input.retention ?? DEFAULT_RETENTION);
    const dailyBudgetBytes = assertBytes(
      input.dailyBudgetBytes ?? DEFAULT_DAILY_BUDGET_BYTES,
      'dailyBudgetBytes',
      MIN_DAILY_BUDGET_BYTES,
    );
    const reserveBytes = assertBytes(
      input.reserveBytes ?? DEFAULT_RESERVE_BYTES,
      'reserveBytes',
      MIN_RESERVE_BYTES,
    );
    const burstWindowMinutes =
      input.burstWindowMinutes !== undefined
        ? assertBurstMinutes(input.burstWindowMinutes, 'burstWindowMinutes')
        : undefined;
    const burstReserveBytes =
      input.burstReserveBytes !== undefined
        ? assertBytes(input.burstReserveBytes, 'burstReserveBytes', MIN_RESERVE_BYTES)
        : undefined;

    const existing = this.#settings.device().machineBackups;
    if (existing.some((m) => m.displayName.toLowerCase() === displayName.toLowerCase())) {
      throw new MachineBackupError(
        'displayName',
        `A machine named ${JSON.stringify(displayName)} already exists.`,
      );
    }
    // Two machines sharing a repository would interleave snapshots under two hosts in one dedup
    // index, and their retention policies would then delete each other's restore points.
    if (existing.some((m) => m.repoPath === repoPath)) {
      throw new MachineBackupError(
        'repoPath',
        `Repository ${JSON.stringify(repoPath)} is already used by another machine. Every machine ` +
          `needs its own — two writers share one snapshot list and one retention policy.`,
      );
    }
    // A mount path the executor also backs up as its own source would put the owner's whole
    // filesystem inside the executor's snapshot as well: the same bytes uploaded twice, against a
    // 70 GB/day account-wide cap. Not an error, though, when that machine already EXCLUDES the
    // mount path from its own walk — that is precisely the standard, expected way to prepare a
    // machine to host a `mounted` executor for something reached through it, and refusing it here
    // would make the safe, correct setup impossible. What the guard must still catch is the mount
    // path landing inside a source it is NOT excluded from.
    if (executor.kind === 'mounted') {
      for (const machine of existing) {
        for (const source of machine.sourcePaths) {
          if (!sourcePathsOverlap(executor.mountPath, source)) continue;
          const covered = machine.excludes.some((ex) => pathIsWithin(executor.mountPath, ex));
          if (covered) continue;
          throw new MachineBackupError(
            'executor',
            `Mount path ${JSON.stringify(executor.mountPath)} sits inside ` +
              `${JSON.stringify(machine.displayName)}'s source ${JSON.stringify(source)} and is not ` +
              `excluded there — those bytes would be uploaded twice, against one account-wide daily ` +
              `allowance. Add ${JSON.stringify(executor.mountPath)} to ${JSON.stringify(machine.displayName)}'s ` +
              `excludes first.`,
          );
        }
      }
    }

    const now = this.#now().toISOString();
    const machine: MachineBackup = {
      id,
      displayName,
      os,
      repoPath,
      sourcePaths,
      excludes: normaliseExcludes(input.excludes),
      enabled: input.enabled ?? true,
      dailyBudgetBytes,
      reserveBytes,
      ...(burstWindowMinutes !== undefined ? { burstWindowMinutes } : {}),
      ...(burstReserveBytes !== undefined ? { burstReserveBytes } : {}),
      retention,
      executor,
      createdAt: now,
      updatedAt: now,
    };

    await this.#settings.updateDevice((draft) => {
      draft.machineBackups.push(machine);
    });

    this.#emit({ type: 'machine-created', machine });
    return machine;
  }

  /**
   * Update a machine's configuration.
   *
   * `repoPath` and `os` are deliberately absent from {@link MachineBackupPatch}: both describe
   * restic's own state rather than a preference. Repointing a machine at another repository would
   * strand every restore point it has, and changing the OS would change the mandatory excludes and
   * the VSS decision under a repository already seeded with the other set.
   */
  async update(id: string, patch: MachineBackupUpdatePatch): Promise<MachineBackup> {
    this.require(id);

    const displayName =
      patch.displayName !== undefined ? nonEmpty(patch.displayName, 'displayName', 128) : undefined;
    if (displayName !== undefined) {
      const clash = this.#settings
        .device()
        .machineBackups.find(
          (m) => m.id !== id && m.displayName.toLowerCase() === displayName.toLowerCase(),
        );
      if (clash !== undefined) {
        throw new MachineBackupError(
          'displayName',
          `A machine named ${JSON.stringify(displayName)} already exists.`,
        );
      }
    }
    const sourcePaths = patch.sourcePaths !== undefined ? assertSourcePaths(patch.sourcePaths) : undefined;
    const excludes = patch.excludes !== undefined ? normaliseExcludes(patch.excludes) : undefined;
    const retention = patch.retention !== undefined ? assertRetention(patch.retention) : undefined;
    const executor = patch.executor !== undefined ? assertExecutor(patch.executor) : undefined;
    const dailyBudgetBytes =
      patch.dailyBudgetBytes !== undefined
        ? assertBytes(patch.dailyBudgetBytes, 'dailyBudgetBytes', MIN_DAILY_BUDGET_BYTES)
        : undefined;
    const reserveBytes =
      patch.reserveBytes !== undefined
        ? assertBytes(patch.reserveBytes, 'reserveBytes', MIN_RESERVE_BYTES)
        : undefined;
    const burstWindowMinutes =
      patch.burstWindowMinutes !== undefined
        ? assertBurstMinutes(patch.burstWindowMinutes, 'burstWindowMinutes')
        : undefined;
    const burstReserveBytes =
      patch.burstReserveBytes !== undefined
        ? assertBytes(patch.burstReserveBytes, 'burstReserveBytes', MIN_RESERVE_BYTES)
        : undefined;

    await this.#settings.updateDevice((draft) => {
      const machine = draft.machineBackups.find((m) => m.id === id);
      if (machine === undefined) throw new MachineBackupNotFoundError(id);
      if (displayName !== undefined) machine.displayName = displayName;
      if (sourcePaths !== undefined) machine.sourcePaths = sourcePaths;
      if (excludes !== undefined) machine.excludes = excludes;
      if (patch.enabled !== undefined) machine.enabled = patch.enabled;
      if (dailyBudgetBytes !== undefined) machine.dailyBudgetBytes = dailyBudgetBytes;
      if (reserveBytes !== undefined) machine.reserveBytes = reserveBytes;
      // `!== undefined`, not truthiness: 0 is the stored off-switch, and a client switching the
      // burst off by writing 0 must not leave the old window behind.
      if (burstWindowMinutes !== undefined) machine.burstWindowMinutes = burstWindowMinutes;
      if (burstReserveBytes !== undefined) machine.burstReserveBytes = burstReserveBytes;
      if (retention !== undefined) machine.retention = retention;
      if (executor !== undefined) machine.executor = executor;
      machine.updatedAt = this.#now().toISOString();
    });

    const machine = this.require(id);
    this.#emit({ type: 'machine-updated', machine });
    return machine;
  }

  /**
   * Forget a machine's configuration.
   *
   * **The restic repository is left untouched**, and that is the point: its snapshots are the only
   * thing that can bring the machine back, so removing a row from a list must never destroy them.
   * Deleting the repository is a separate, explicit act with its own confirmation.
   */
  async remove(id: string): Promise<void> {
    this.require(id);
    await this.#settings.updateDevice((draft) => {
      draft.machineBackups = draft.machineBackups.filter((m) => m.id !== id);
    });
    this.#emit({ type: 'machine-removed', machineId: id });
  }

  /**
   * Record the outcome of a run. The daemon calls this after every finished run — the only writer
   * of `lastRun` and `firstSnapshotAt`.
   *
   * `firstSnapshotAt` is set **once**, by the first run that actually committed a snapshot, and is
   * never moved afterwards: it answers "when did this machine become recoverable at all", which is
   * a different question from "when was the last restore point" and must not be overwritten by it.
   *
   * `seedUploadedBytes` accumulates only while that is still unset — including the run that finally
   * sets it, whose bytes were part of the seed too.
   *
   * `windowSpend` rides along on the same write rather than taking one of its own: it is produced at
   * exactly this moment (a run's spending is only known once it has ended) and a second
   * `updateDevice` would be a second fsync per run for one number. Passing `undefined` LEAVES the
   * stored counter alone — a run that spent nothing measurable must not erase what earlier runs in
   * the same window already charged.
   */
  async recordRun(
    id: string,
    run: MachineBackupRun,
    windowSpend?: MachineWindowSpend,
    unverified = false,
  ): Promise<void> {
    await this.#settings.updateDevice((draft) => {
      const machine = draft.machineBackups.find((m) => m.id === id);
      if (machine === undefined) return; // machine removed mid-run — nothing to record onto
      machine.lastRun = run;
      if (windowSpend !== undefined) machine.windowSpend = { ...windowSpend };
      const seeding = machine.firstSnapshotAt === undefined;
      if (seeding && run.uploadedBytes !== undefined && run.uploadedBytes > 0) {
        machine.seedUploadedBytes = (machine.seedUploadedBytes ?? 0) + run.uploadedBytes;
      }
      // `ok` too: a run that lost its shadow copy has a snapshot id, but no restore point to rely on.
      if (run.ok && run.snapshotId !== undefined && seeding) {
        machine.firstSnapshotAt = run.finishedAt ?? run.startedAt;
      }
      const list = lostShadowCopy(run) ? 'damagedSnapshots' : unverified && run.ok ? 'unverifiedSnapshots' : undefined;
      if (list !== undefined && run.snapshotId !== undefined && !isDamagedSnapshot(run.snapshotId, machine[list])) {
        machine[list] = [...(machine[list] ?? []), run.snapshotId].slice(-DAMAGED_SNAPSHOT_LIMIT);
      }
    });
    this.#emit({ type: 'run-recorded', machineId: id, run });
  }

  /**
   * Forget the remembered ids whose snapshot a complete listing no longer has. Only ids in `known`,
   * i.e. remembered before the listing began: a run may have added one since. An empty listing
   * drops nothing, it is also what a missing repository looks like.
   */
  async dropMissingSnapshots(id: string, known: readonly string[], listedIds: readonly string[]): Promise<void> {
    const gone = known.filter((k) => !isDamagedSnapshot(k, listedIds));
    if (listedIds.length === 0 || gone.length === 0) return;
    await this.#settings.updateDevice((draft) => {
      const machine = draft.machineBackups.find((m) => m.id === id);
      if (machine === undefined) return;
      for (const list of ['damagedSnapshots', 'unverifiedSnapshots'] as const) {
        const left = (machine[list] ?? []).filter((k) => !gone.includes(k));
        if (left.length > 0) machine[list] = left;
        else delete machine[list];
      }
    });
  }

  /**
   * Persist the window counter on its own — for a run that was *suspended* at the brake rather than
   * ended (ADR-0019). There is no run to record yet, but what it spent has to survive a restart for
   * the same reason a finished run's does: the restart is otherwise the way a braked machine gets
   * its day's budget a second time.
   */
  async recordWindowSpend(id: string, windowSpend: MachineWindowSpend): Promise<void> {
    await this.#settings.updateDevice((draft) => {
      const machine = draft.machineBackups.find((m) => m.id === id);
      if (machine === undefined) return; // machine removed mid-run
      machine.windowSpend = { ...windowSpend };
    });
  }

  /**
   * Record how the last `restic forget` went.
   *
   * Persisted rather than logged because retention is the only thing that decides which days a user
   * can actually go back to, and its failures are silent by construction: `forget` runs after the
   * backup has already succeeded, so a broken policy shows up nowhere on a card that says
   * "Protected". Found live 2026-09-07 — a stale exclusive lock had failed every retention run on
   * one machine for fourteen days, and the only trace was a `warn` line nobody reads.
   *
   * Deliberately NOT a `hold`: nothing is wrong with the *backup*, restore points are still being
   * created, and no user action is required to keep the machine protected. It is a fact to show,
   * not a reason to stop.
   */
  async recordRetention(id: string, outcome: MachineRetentionOutcome): Promise<void> {
    await this.#settings.updateDevice((draft) => {
      const machine = draft.machineBackups.find((m) => m.id === id);
      if (machine === undefined) return; // machine removed mid-run — nothing to record onto
      machine.lastRetention = { ...outcome };
    });
  }

  /**
   * Record one restore-test result against a machine and return what was stored.
   *
   * The time is stamped HERE: a reporter cannot backdate a proof to look fresh or post-date one to
   * look newer than a failure. Validation throws {@link RestoreProofError} naming the field; an
   * unknown machine throws {@link MachineBackupNotFoundError} (unlike {@link recordRun}, this is a
   * request from outside, so a typo must be an error, not a silent no-op).
   */
  async recordProof(id: string, input: RestoreProofInput, now: Date = new Date()): Promise<RestoreProof> {
    const proof = buildProof(input, now);
    let found = false;
    await this.#settings.updateDevice((draft) => {
      const machine = draft.machineBackups.find((m) => m.id === id);
      if (machine === undefined) return;
      found = true;
      machine.proofs = appendProof(machine.proofs ?? [], proof);
    });
    if (!found) throw new MachineBackupNotFoundError(id);
    return proof;
  }
}

// ── field validation ─────────────────────────────────────────────────────────────────────────

function nonEmpty(value: string, field: string, maxLength: number): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length === 0) throw new MachineBackupError(field, `${field} is required.`);
  if (trimmed.length > maxLength) throw new MachineBackupError(field, `${field} is too long.`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new MachineBackupError(field, `${field} cannot contain control characters.`);
  }
  return trimmed;
}

function assertOs(os: unknown): MachineOs {
  if (os === 'windows' || os === 'linux' || os === 'macos' || os === 'other') return os;
  throw new MachineBackupError('os', `Unknown machine OS ${JSON.stringify(os)}.`);
}

/**
 * Source paths: absolute, non-overlapping, at least one.
 *
 * A filesystem root is explicitly **allowed** here, unlike everywhere else in this codebase — see
 * `normaliseSourcePath`. Capturing `C:/` is the whole feature.
 */
function assertSourcePaths(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new MachineBackupError('sourcePaths', 'A machine backup needs at least one source path.');
  }
  if (input.length > 64) {
    throw new MachineBackupError('sourcePaths', 'Too many source paths.');
  }
  const out: string[] = [];
  for (const raw of input) {
    const path = normaliseSourcePath(raw);
    for (const other of out) {
      if (sourcePathsOverlap(path, other)) {
        throw new MachineBackupError(
          'sourcePaths',
          `Source paths ${JSON.stringify(path)} and ${JSON.stringify(other)} overlap — restic ` +
            `would walk the same tree twice for one snapshot.`,
        );
      }
    }
    out.push(path);
  }
  return out;
}

function assertRetention(input: unknown): BackupRetention {
  if (typeof input !== 'object' || input === null) {
    throw new MachineBackupError('retention', 'retention must be an object.');
  }
  const record = input as Record<string, unknown>;
  const keepDaily = record['keepDaily'];
  const keepWeekly = record['keepWeekly'];
  for (const [field, value] of [
    ['keepDaily', keepDaily],
    ['keepWeekly', keepWeekly],
  ] as const) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 3650) {
      throw new MachineBackupError(field, `${field} must be an integer between 0 and 3650.`);
    }
  }
  if ((keepDaily as number) + (keepWeekly as number) < 1) {
    throw new MachineBackupError(
      'retention',
      'A retention policy that keeps nothing would delete every restore point this machine has.',
    );
  }
  return { keepDaily: keepDaily as number, keepWeekly: keepWeekly as number };
}

function assertExecutor(input: unknown): MachineBackupExecutor {
  if (typeof input !== 'object' || input === null) {
    throw new MachineBackupError('executor', 'executor must be an object.');
  }
  const record = input as Record<string, unknown>;
  if (record['kind'] === 'self') return { kind: 'self' };
  if (record['kind'] !== 'mounted') {
    throw new MachineBackupError('executor', `Unknown executor kind ${JSON.stringify(record['kind'])}.`);
  }
  const snapshotHost = nonEmpty(String(record['snapshotHost'] ?? ''), 'executor.snapshotHost', 253);
  if (snapshotHost.includes(',')) {
    // restic splits comma-separated values in several of its flags; a host with one in it would
    // stop `forget --host` from ever matching the snapshots it is supposed to age out.
    throw new MachineBackupError('executor.snapshotHost', 'A snapshot host cannot contain a comma.');
  }
  const mountPath = normaliseSourcePath(record['mountPath'], 'executor.mountPath');
  return { kind: 'mounted', snapshotHost, mountPath };
}

/**
 * A byte budget must be a plausible integer inside its own floor and ceiling. 1 TB is far past any
 * daily account cap; the floors are {@link MIN_DAILY_BUDGET_BYTES}/{@link MIN_RESERVE_BYTES}.
 *
 * **Rejected, never clamped** — same as every other field here, and for a stronger reason: silently
 * raising a `reserveBytes: 0` to 2 GB would leave the caller believing it had turned the reserve
 * off, and the next thing that reads the setting back (the GUI's card) would disagree with what was
 * sent. A refusal says which number was wrong.
 */
function assertBytes(value: unknown, field: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 1024 ** 4) {
    throw new MachineBackupError(
      field,
      `${field} must be a whole number of bytes between ${String(min)} and 1 TB.`,
    );
  }
  return value;
}

/**
 * The burst window in whole minutes between 0 and {@link MAX_BURST_WINDOW_MINUTES}. Rejected, never
 * clamped — same discipline as {@link assertBytes}: a silently narrowed window would leave the
 * caller believing the burst covered more of the run-up to the reset than it does, and a silently
 * widened one invites exactly the quota 403 the burst reserve exists to prevent.
 */
function assertBurstMinutes(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_BURST_WINDOW_MINUTES
  ) {
    throw new MachineBackupError(
      field,
      `${field} must be a whole number of minutes between 0 and ${String(MAX_BURST_WINDOW_MINUTES)}.`,
    );
  }
  return value;
}
