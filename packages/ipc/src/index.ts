/**
 * @lowscramble/ipc — the control-API contract between the daemon and its clients (CLI + Electron
 * desktop, same-host or another tailnet device).
 *
 * Two transports, same `ControlServer`/`ControlClient`, same routing/auth:
 *  - **Unix domain socket (Linux/macOS) / named pipe (Windows)** — the default, same-host only,
 *    kernel-enforced access control, no TCP port (ADR-0004).
 *  - **TCP bound to a Tailscale tailnet IPv4 address** — for a GUI on a different tailnet device
 *    to reach a daemon elsewhere (e.g. a headless home server). Never `0.0.0.0`, never a plain
 *    LAN/loopback address; a bearer token is mandatory on this transport (ADR-0007).
 *
 * Pure types + a thin client; holds no secrets.
 *
 * **Design rule for this file: no secret ever crosses this boundary in either direction.** A
 * passphrase may travel *inward* on an explicit unlock/create request (it has nowhere else to
 * come from), but nothing in any response type may carry key material — only `*KeyRef` handles.
 */

import type {
  CryptOptions,
  FolderPair,
  UploadPriority,
  Vault,
  VaultEncryption,
  VaultMode,
  diag,
} from '@lowscramble/core';

export type { UploadPriority, VaultEncryption };

export interface BridgeInfo {
  running: boolean;
  url: string;
  healthy: boolean;
  /** Populated when `healthy` is false: the last error the supervisor saw. */
  lastError?: string;
  /** Consecutive restarts in the current crash-loop window. */
  restarts: number;
}

export type VaultUiState = 'locked' | 'unlocked' | 'ciphertext-only';

/** Where a sync job is in its lifecycle. `conflict` is terminal-until-resolved (ADR-0005). */
export type SyncPhase =
  | 'idle'
  | 'queued'
  | 'checking'
  | 'transferring'
  | 'done'
  | 'conflict'
  /** Declined before it started — a decision is waiting for the user, nothing is broken. */
  | 'blocked'
  | 'error'
  | 'cancelled';

export interface SyncProgress {
  vaultId: string;
  /** The folder pair this job belongs to. */
  pairId: string;
  jobId: string;
  phase: SyncPhase;
  transferredBytes: number;
  totalBytes?: number;
  files: number;
  totalFiles?: number;
  errors: number;
  etaSeconds?: number;
  /** Bytes/second over the last sample window. */
  speedBps?: number;
  /** Path currently being transferred, for the GUI's activity line. */
  currentFile?: string;
}

/**
 * A file that changed on both sides between runs. Per ADR-0005 the engine NEVER picks a winner:
 * both versions are preserved and surfaced here for the user to decide.
 */
export interface SyncConflict {
  vaultId: string;
  pairId: string;
  /** Path relative to the pair's local root. */
  path: string;
  detectedAt: string; // ISO 8601
  localSize?: number;
  remoteSize?: number;
  localModified?: string; // ISO 8601
  /**
   * The bridge exposes no remote modtime (ADR-0005), so this is the *upload* time, not the
   * authoring time. The GUI must label it as such rather than presenting it as "modified".
   */
  remoteUploadedAt?: string;
}

/** Field-for-field mirror of core's `SyncPlan` — what a refused run would have uploaded. */
export interface SyncPlanInfo {
  files: number;
  bytes: number;
  /** `estimate` is an upper bound, never a measurement. Never render it as exact. */
  confidence: 'exact' | 'estimate';
  /** Net of bytes committed to runs already in flight — see {@link UploadQuotaStatus.reservedBytes}. */
  remainingBytes: number;
  budgetBytes: number;
  /** Epoch ms. Present only when waiting actually helps. */
  retryAt?: number;
  /** Present only when no amount of waiting is enough in one day. */
  daysNeeded?: number;
}

/**
 * What a client may offer for a held pair.
 *
 * **The daemon computes the list**, per pair, per hold, and `sync.decide` re-runs the same
 * computation before acting — so what is advertised and what is enforced can never drift. A client
 * renders exactly these and nothing else; inventing a fifth button gets `unsupported`.
 */
export type QuotaChoice =
  /** Pause until `plan.retryAt` and resume unattended. Needs `retryAt` AND a scheduled pair. */
  | 'wait'
  /** One run capped at today's remaining plan, then ask again. Backup-kind refusals only. */
  | 'today-only'
  /** A capped run every day until the folder fits. Backup-kind refusals only. */
  | 'daily'
  /** Stop asking. The pair stays held, stops counting as pending, and is not re-checked. */
  | 'dismiss';

/**
 * Why a pair will not make progress unaided. `undefined` is the normal case.
 *
 * A union rather than booleans: the states are mutually exclusive by construction, and a client
 * must never render two at once. **`needs-decision` is not a failure** — nothing is broken and
 * nothing was changed on either side.
 */
export type PairHold =
  | {
      kind: 'needs-decision';
      /** ISO 8601 — when the run was first declined. Survives a daemon restart. */
      since: string;
      /** One honest sentence, already written for display. */
      message: string;
      /** Absent only for a hold persisted by an older build. */
      plan?: SyncPlanInfo;
      /** Never empty — always at least `['dismiss']`. */
      choices: QuotaChoice[];
      /** Set by `dismiss`: still held, no longer counted as pending, no longer re-checked. */
      acknowledgedAt?: string;
      /** Epoch ms; the scheduler pays for one fresh estimate at or after this. */
      recheckAt?: number;
      /** True while a `daily` decision is in force for this pair. */
      staged?: boolean;
    }
  | {
      kind: 'waiting-for-quota';
      /** Epoch ms. Resumes by itself; nobody has to act. */
      until: number;
      cause: 'cap-reached' | 'you-chose-to-wait' | 'budget-spent';
      /**
       * What is still left to send, re-measured by the run that just paced itself.
       *
       * Only ever present with `cause: 'budget-spent'` — the staged case. It is what lets the row
       * count *down* ("about 2 days left" after "about 3"), which is the only visible proof that a
       * multi-day upload is progressing at all: each slice looks identical otherwise.
       */
      plan?: SyncPlanInfo;
      /** True while a standing `daily` arrangement is in force — the row offers a way to stop it. */
      staged?: boolean;
    }
  | { kind: 'parked'; needsResync: boolean };

/**
 * The daily UPLOAD allowance. Unrelated to {@link DaemonStatus.account}, which is total storage —
 * two different numbers that would be very easy to confuse in a UI.
 */
export interface UploadQuotaStatus {
  /** 70 GB, the account's rolling-24 h upload cap. */
  capBytes: number;
  /** The device's planning ceiling as a fraction of the cap. */
  ceilingFraction: number;
  /** `capBytes * ceilingFraction` — what a *planned* action may reach. */
  budgetBytes: number;
  /**
   * Uploads counted against the allowance in the current window.
   *
   * Read {@link source} before rendering this. When `source` is `'account'` it is the server's own
   * figure — every device, plus Scramble's own apps — and may be stated plainly. When it is
   * `'device-estimate'` the server figure was unavailable and this is only what *this* daemon
   * moved, i.e. a lower bound, and must be worded as one.
   */
  usedBytes: number;
  /**
   * Where {@link usedBytes} came from.
   *
   * `account` — `scramble-cli info`'s Daily Upload Quota block: authoritative, all devices.
   * `device-estimate` — the local rolling-24 h ledger, used only while the server figure is
   * missing or stale. **The difference is not cosmetic**: one is a fact, the other is a floor, and
   * a UI that presents the second as the first is guessing with the user's quota.
   */
  source: 'account' | 'device-estimate';
  /**
   * What **this device** uploaded in the last 24 h, from the local ledger — always present, even
   * when `source` is `'account'`.
   *
   * Kept alongside the account total precisely so a client can show the split: this machine's
   * share, and by subtraction everything else on the account. That is the only attribution the
   * server figure cannot give, and the only one the ledger can.
   */
  thisDeviceBytes: number;
  /** Bytes committed to runs in flight. In-memory; never survives a restart. */
  reservedBytes: number;
  /** `max(0, budgetBytes - usedBytes - reservedBytes)`. */
  remainingBytes: number;
  /**
   * Epoch ms the allowance next frees up. From the server's own "Reset in" when
   * {@link source} is `'account'`, otherwise the ledger's oldest-bucket estimate.
   */
  nextResetAt: number;
}

/** Per-folder-pair status — one row in the GUI's vault detail view. */
export interface FolderPairStatus {
  pairId: string;
  localPath: string;
  remoteSubpath: string;
  mode: VaultMode;
  enabled: boolean;
  /**
   * Who gets the day's upload allowance first. Absent means `normal`.
   *
   * On the status wire and not only on `FolderPair` because the edit dialog has to show the
   * *current* value to let the user change it, and the GUI never fetches raw folder pairs.
   */
  uploadPriority?: UploadPriority;
  /**
   * True while this folder is under a standing "send a slice a day" arrangement.
   *
   * **On the pair, not only inside {@link PairHold}.** Staging outlives any particular hold: the
   * moment a slice starts, the hold that asked the question is cleared, and if that slice then
   * fails for an ordinary reason (bridge down, network) there is no hold at all — so a hold-only
   * flag made the arrangement invisible exactly when the user most needed to know it was still in
   * force, and left "stop sending it daily" unreachable. Observed live, 2026-07-27.
   */
  staged?: boolean;
  progress?: SyncProgress;
  lastSync?: { at: string; ok: boolean; summary: string };
  conflictCount: number;
  /** True until the first successful `bisync --resync` baseline exists for this pair. */
  needsResync: boolean;
  /**
   * Set when the pair will not run again unaided.
   *
   * Deliberately NOT derived from `lastSync.ok`: a declined run is not a failed one, and it must
   * survive a reconnect — `progress` is transient and is wiped when the client reconnects, so a
   * refusal that only lived there would vanish the moment the window was reopened.
   */
  hold?: PairHold;
  /** Epoch ms of the next scheduled attempt, when one exists. */
  nextRunAt?: number;
}

export interface VaultStatus {
  id: string;
  name: string;
  state: VaultUiState;
  /**
   * ADR-0014. The GUI needs this to tell "unlocked because you typed the passphrase" apart from
   * "there is no passphrase" — the same `state` for two very different things.
   */
  encryption: VaultEncryption;
  scrambleRemotePath: string;
  folders: FolderPairStatus[];
  lastSync?: { at: string; ok: boolean; summary: string };
  /** Sum over folder pairs, so the GUI's vault card needs no client-side aggregation. */
  totalConflicts: number;
}

export type DaemonHealth = 'starting' | 'ready' | 'degraded' | 'logged-out';

export interface DaemonStatus {
  version: string;
  health: DaemonHealth;
  /** Hostname of the machine the daemon runs on — the GUI may be on a different one. */
  host: string;
  platform: NodeJS.Platform;
  /** Whether a Scramble session is present and usable. */
  loggedIn: boolean;
  account?: { email: string; plan?: string; usedBytes?: number; quotaBytes?: number };
  /**
   * The daily upload allowance. Optional because a client may be driving an older daemon over the
   * tailnet — guard at runtime, do not assume.
   */
  upload?: UploadQuotaStatus;
  bridge: BridgeInfo;
  rclone: { running: boolean; version?: string; rcUrl?: string };
  vaults: VaultStatus[];
  /** Set when `health` is `degraded`. */
  issues: string[];
}

/** One entry in the daemon's rolling activity log — the GUI's "Recent activity" feed. */
export interface ActivityEntry {
  id: string;
  at: string; // ISO 8601
  level: 'info' | 'warn' | 'error';
  vaultId?: string;
  pairId?: string;
  message: string;
}

/** A directory entry returned by `fs.list` — used by the GUI's remote folder picker. */
export interface FsEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  /** False when the daemon cannot read the entry (permissions) — GUI greys it out. */
  readable: boolean;
}

export interface VaultCreateInput {
  name: string;
  /** Omit to let the daemon derive one from `name`. */
  scrambleRemotePath?: string;
  defaultMode: VaultMode;
  /**
   * ADR-0014. Omit for `scramble` — Scramble Cloud's own end-to-end encryption, no passphrase.
   * `passphrase` adds our own `rclone crypt` layer on top and then requires {@link passphrase}.
   */
  encryption?: VaultEncryption;
  /** Only meaningful with `encryption: 'passphrase'`. */
  crypt?: Partial<CryptOptions>;
  /**
   * Passphrase the vault's crypt key is derived from. **Required with `encryption: 'passphrase'`
   * and rejected otherwise.** Travels inward only, is stored via `SecretStore`, and is never
   * echoed back in any response.
   */
  passphrase?: string;
}

export interface VaultPatch {
  name?: string;
  defaultMode?: VaultMode;
  scheduleIntervalSeconds?: number;
}

export interface FolderAddInput {
  vaultId: string;
  localPath: string;
  /** Omit to derive from the local folder's basename. */
  remoteSubpath?: string;
  /** Omit to inherit the vault's `defaultMode`. */
  mode?: VaultMode;
  excludes?: string[];
  uploadPriority?: UploadPriority;
}

export interface FolderPatch {
  mode?: VaultMode;
  enabled?: boolean;
  excludes?: string[];
  remoteSubpath?: string;
  /** Who gets the day's upload allowance first. See core's `FolderPair.uploadPriority`. */
  uploadPriority?: UploadPriority;
}

export interface DeviceSettingsPatch {
  deviceName?: string;
  bandwidthKiBps?: number | null;
  autoSyncEnabled?: boolean;
  launchAtLogin?: boolean;
  /**
   * How much of the daily upload cap a *planned* run may consume, 0.05–1.
   *
   * The GUI's "size of a day" slider. Device-local: it describes this machine's appetite, and
   * lowering it does not stop another device from spending the same account-wide allowance.
   * Clamped by the daemon rather than trusted — a hand-sent `0` would make every run refuse itself.
   */
  quotaCeilingFraction?: number;
}

/** Requests the daemon accepts. Interactive steps (2FA) are handled out-of-band by the daemon. */
export type ControlRequest =
  // ── status & session ───────────────────────────────────────────────────────
  | { op: 'status' }
  | { op: 'login'; email: string; password: string }
  | { op: 'login.verify'; code: string }
  | { op: 'logout' }
  // ── vaults ─────────────────────────────────────────────────────────────────
  | { op: 'vault.list' }
  | { op: 'vault.create'; input: VaultCreateInput }
  | { op: 'vault.update'; vaultId: string; patch: VaultPatch }
  /**
   * `deleteRemote: true` destroys the vault's ciphertext in Scramble Cloud. The GUI must require
   * an explicit typed confirmation before ever sending that.
   */
  | { op: 'vault.delete'; vaultId: string; deleteRemote: boolean }
  | { op: 'vault.unlock'; vaultId: string; passphrase: string }
  | { op: 'vault.lock'; vaultId: string }
  // ── folder pairs ───────────────────────────────────────────────────────────
  | { op: 'folder.add'; input: FolderAddInput }
  | { op: 'folder.update'; vaultId: string; pairId: string; patch: FolderPatch }
  | { op: 'folder.remove'; vaultId: string; pairId: string }
  // ── sync ───────────────────────────────────────────────────────────────────
  | { op: 'sync.now'; vaultId: string; pairId?: string }
  | { op: 'sync.cancel'; vaultId: string; pairId?: string }
  /** Re-establish the bisync baseline (`--resync`). Required on first run and after an abort. */
  | { op: 'sync.resync'; vaultId: string; pairId: string }
  /**
   * Answer a {@link PairHold} of kind `needs-decision`.
   *
   * Refused with `unsupported` unless `choice` is in that hold's own `choices` — the GUI presents,
   * the daemon decides. A client that hard-codes a choice is rejected, not obeyed.
   */
  | { op: 'sync.decide'; vaultId: string; pairId: string; choice: QuotaChoice }
  /**
   * End a standing `daily` arrangement. Idempotent; does nothing if the pair is not staged.
   *
   * Deliberately its own op rather than a `sync.decide` choice: `decide` answers an open question,
   * and a staged pair has none — the question was answered, which is why it is staged.
   */
  | { op: 'sync.unstage'; vaultId: string; pairId: string }
  // ── conflicts (ADR-0005) ───────────────────────────────────────────────────
  | { op: 'conflict.list'; vaultId?: string }
  | { op: 'conflict.resolve'; vaultId: string; pairId: string; path: string; keep: 'local' | 'remote' }
  // ── settings ───────────────────────────────────────────────────────────────
  | { op: 'settings.get' }
  | { op: 'settings.set'; patch: DeviceSettingsPatch }
  // ── browsing & diagnostics ─────────────────────────────────────────────────
  /** List directories on the DAEMON's filesystem, so a remote GUI can pick server folders. */
  | { op: 'fs.list'; path: string }
  | { op: 'fs.roots' }
  | { op: 'activity.list'; vaultId?: string; limit?: number }
  | { op: 'bridge.restart' }
  /**
   * Voluntary, planned shutdown — the safe alternative to killing the daemon process from outside
   * it. Refuses new sync work immediately and lets any already-running job finish naturally (never
   * cancelled) up to `timeoutMs`, falling back to a cancel-based stop only if that deadline passes.
   * The daemon then exits on its own; a supervisor (the desktop app's `LocalDaemonSupervisor`, or
   * systemd) restarts it exactly as it would any other exit, which is what makes this the safe way
   * to pick up a freshly-built daemon during development, or (later) an auto-update.
   */
  | { op: 'daemon.shutdown'; timeoutMs?: number }
  /**
   * Measure THIS daemon's own throughput — the GUI's "Geek mode" speed test. Deliberately
   * self-measuring: a remote GUI asks each device to time itself, rather than timing the tailnet
   * hop, so the result is that machine's real ceiling (ADR-0011) and not the path to it.
   *
   * Costs real upload quota and writes a disposable probe to the vault root, so it only ever runs
   * on an explicit user action — never on a schedule.
   */
  | { op: 'diag.speedtest'; probeBytes?: number };

export type ControlOp = ControlRequest['op'];

/** Maps each request op to the shape of `ControlResponse.data` it resolves with. */
export interface ControlResultMap {
  'status': DaemonStatus;
  'login': { needsVerification: boolean };
  'login.verify': { ok: true };
  'logout': { ok: true };
  'vault.list': { vaults: Vault[] };
  'vault.create': { vault: Vault };
  'vault.update': { vault: Vault };
  'vault.delete': { ok: true };
  'vault.unlock': { state: VaultUiState };
  'vault.lock': { state: VaultUiState };
  'folder.add': { pair: FolderPair };
  'folder.update': { pair: FolderPair };
  'folder.remove': { ok: true };
  'sync.now': { jobIds: string[] };
  'sync.cancel': { cancelled: string[] };
  'sync.resync': { jobId: string };
  /** `jobId` when the choice started work now; `resumesAt` (epoch ms) when it scheduled it. */
  'sync.decide': { accepted: true; jobId?: string; resumesAt?: number };
  'sync.unstage': { ok: true };
  'conflict.list': { conflicts: SyncConflict[] };
  'conflict.resolve': { ok: true };
  'settings.get': { device: unknown; global: unknown };
  'settings.set': { ok: true };
  'fs.list': { path: string; parent?: string; entries: FsEntry[] };
  'fs.roots': { roots: FsEntry[] };
  'activity.list': { entries: ActivityEntry[] };
  'bridge.restart': { bridge: BridgeInfo };
  'daemon.shutdown': { accepted: boolean };
  'diag.speedtest': { report: diag.SpeedTestReport };
}

/** Result type for a given op — lets clients write `ResultOf<'status'>` instead of casting. */
export type ResultOf<Op extends ControlOp> = Op extends keyof ControlResultMap
  ? ControlResultMap[Op]
  : never;

/** Stable, machine-readable error codes. The GUI branches on these, never on `message`. */
export type ControlErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'not_found'
  | 'conflict'
  | 'locked'
  | 'logged_out'
  | 'bridge_down'
  | 'rclone_failed'
  | 'needs_resync'
  | 'busy'
  | 'unsupported'
  | 'internal';

export interface ControlResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: { code: ControlErrorCode | string; message: string };
}

/** Events the daemon streams to clients (progress, bridge up/down, vault state changes). */
export type ControlEvent =
  | { type: 'sync.progress'; progress: SyncProgress }
  | { type: 'bridge.status'; bridge: BridgeInfo }
  | { type: 'vault.state'; vaultId: string; state: VaultUiState }
  | { type: 'conflict.new'; conflict: SyncConflict }
  | { type: 'activity'; entry: ActivityEntry }
  | { type: 'status'; status: DaemonStatus };

// Transport (Unix domain socket / named pipe serving HTTP; ADR-0004)
export * from './socketPath.js';
export * from './server.js';
export * from './client.js';
