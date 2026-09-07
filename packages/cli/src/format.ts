/**
 * Pure rendering. Nothing in here does I/O, reads the clock, or talks to the daemon — every
 * function takes its inputs (including `now`) explicitly so it can be unit-tested without a
 * running daemon. `run.ts` is the only module allowed to print.
 */
import { shortCommit } from '@lowscramble/ipc';
import type {
  ActivityEntry,
  BuildStamp,
  ControlEvent,
  DaemonStatus,
  FolderPairStatus,
  SyncConflict,
  SyncPhase,
  SyncProgress,
  VaultUiState,
} from '@lowscramble/ipc';
import { cell, renderFields, renderTable, sanitizeText, type Colors, type Style } from './colors.js';
import type { Vault } from './types.js';

export const NONE = '-';

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;

export function formatBytes(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return NONE;
  if (n < 0) return NONE;
  if (n < 1024) return `${Math.round(n)} B`;
  let v = n;
  let i = 0;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${BYTE_UNITS[i] ?? 'B'}`;
}

export function formatRate(bps: number | undefined): string {
  if (bps === undefined || !Number.isFinite(bps)) return NONE;
  return `${formatBytes(bps)}/s`;
}

export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return NONE;
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d${String(h % 24).padStart(2, '0')}h`;
}

/** "3m ago" / "just now". `now` is injected so this is deterministic in tests. */
export function formatRelative(iso: string | undefined, now: number): string {
  if (iso === undefined || iso === '') return NONE;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const delta = Math.round((now - t) / 1000);
  if (delta < -1) return `in ${formatDuration(-delta)}`;
  if (delta < 5) return 'just now';
  return `${formatDuration(delta)} ago`;
}

/** Local wall-clock time for log-style lines. Falls back to the raw value if unparseable. */
export function formatClock(iso: string, tz?: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  return t.toLocaleTimeString('en-GB', {
    hour12: false,
    ...(tz !== undefined ? { timeZone: tz } : {}),
  });
}

export function truncate(s: string, max: number): string {
  if (max <= 1 || s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

// ── state / phase styling ────────────────────────────────────────────────────

export function vaultStateStyle(state: VaultUiState, c: Colors): Style {
  switch (state) {
    case 'unlocked':
      return c.green;
    case 'locked':
      return c.yellow;
    case 'ciphertext-only':
      return c.dim;
  }
}

export function phaseStyle(phase: SyncPhase, c: Colors): Style {
  switch (phase) {
    case 'done':
      return c.green;
    case 'error':
      return c.red;
    case 'conflict':
      return c.magenta;
    // Amber, not red: nothing failed — the run was declined and is waiting on a decision.
    case 'blocked':
      return c.yellow;
    case 'cancelled':
      return c.dim;
    case 'transferring':
    case 'checking':
      return c.cyan;
    case 'queued':
    case 'idle':
      return c.dim;
  }
}

export function levelStyle(level: ActivityEntry['level'], c: Colors): Style {
  return level === 'error' ? c.red : level === 'warn' ? c.yellow : c.plain;
}

/** Phases after which a job will produce no further progress events. */
export function isTerminalPhase(phase: SyncPhase): boolean {
  return phase === 'done' || phase === 'error' || phase === 'cancelled' || phase === 'conflict';
}

// ── status ───────────────────────────────────────────────────────────────────

function healthStyle(status: DaemonStatus, c: Colors): Style {
  switch (status.health) {
    case 'ready':
      return c.green;
    case 'starting':
      return c.cyan;
    case 'degraded':
      return c.yellow;
    case 'logged-out':
      return c.red;
  }
}

/**
 * `build 4454c3f`, or `build 4454c3f (uncommitted)` — which build a version number actually is.
 *
 * `undefined` for a daemon that sends no stamp (an older one, or an unstamped build): the field is
 * dropped from the line rather than rendered as "unknown", because on one dense status line an
 * absent build is not worth a column. The `build` word is there so the sha is never mistaken for a
 * vault id, and the dirty marker is a word rather than a `-dirty` suffix so nobody pastes it into
 * `git show`.
 */
function buildField(build: BuildStamp | undefined): string | undefined {
  const short = shortCommit(build);
  if (short === undefined || build === undefined) return undefined;
  return `build ${short}${build.dirty === true ? ' (uncommitted)' : ''}`;
}

export function formatStatus(status: DaemonStatus, c: Colors, now: number): string {
  const out: string[] = [];
  const daemonLine = [`v${status.version}`, buildField(status.build), status.host, status.platform]
    .filter((part): part is string => part !== undefined)
    .join(' · ');
  const fields: [string, string][] = [
    ['daemon', `${healthStyle(status, c)(status.health)}  ${c.dim(daemonLine)}`],
  ];

  if (status.loggedIn && status.account) {
    const a = status.account;
    const quota =
      a.usedBytes !== undefined && a.quotaBytes !== undefined
        ? `  ${formatBytes(a.usedBytes)} of ${formatBytes(a.quotaBytes)} used`
        : '';
    fields.push(['account', `${a.email}${a.plan !== undefined ? c.dim(` (${a.plan})`) : ''}${quota}`]);
  } else if (status.loggedIn) {
    // Signed in, but the account/quota snapshot hasn't loaded yet (the daemon fetches it in the
    // background — briefly the case right after a restart). Do NOT render this as "logged out".
    fields.push(['account', `signed in  ${c.dim('· loading account…')}`]);
  } else {
    fields.push(['account', c.red('logged out')]);
  }

  const b = status.bridge;
  const bridgeState = !b.running
    ? c.red('stopped')
    : b.healthy
      ? c.green('healthy')
      : c.yellow('unhealthy');
  const bridgeExtra = [b.url, b.restarts > 0 ? `${b.restarts} restarts` : '', b.lastError ?? '']
    .filter((s) => s !== '')
    .join(' · ');
  fields.push(['bridge', `${bridgeState}${bridgeExtra !== '' ? `  ${c.dim(bridgeExtra)}` : ''}`]);

  const r = status.rclone;
  const rcloneExtra = [r.version ?? '', r.rcUrl ?? ''].filter((s) => s !== '').join(' · ');
  fields.push([
    'rclone',
    `${r.running ? c.green('running') : c.dim('stopped')}${rcloneExtra !== '' ? `  ${c.dim(rcloneExtra)}` : ''}`,
  ]);

  out.push(renderFields(fields, c));

  if (status.issues.length > 0) {
    out.push('');
    out.push(c.yellow('issues'));
    for (const issue of status.issues) out.push(`  ! ${issue}`);
  }

  out.push('');
  if (status.vaults.length === 0) {
    out.push(c.dim('no vaults configured — create one with: lowscramble vault add <name>'));
  } else {
    const rows = status.vaults.map((v) => [
      cell(v.name, c.bold),
      cell(v.state, vaultStateStyle(v.state, c)),
      cell(String(v.folders.length)),
      cell(String(v.totalConflicts), v.totalConflicts > 0 ? c.magenta : c.dim),
      cell(
        v.lastSync
          ? `${formatRelative(v.lastSync.at, now)}${v.lastSync.ok ? '' : ' (failed)'}`
          : NONE,
        v.lastSync && !v.lastSync.ok ? c.red : c.plain,
      ),
      cell(v.id, c.dim),
    ]);
    out.push(
      renderTable(['vault', 'state', 'folders', 'conflicts', 'last sync', 'id'], rows, c, [
        'l',
        'l',
        'r',
        'r',
        'l',
        'l',
      ]),
    );

    const active = status.vaults
      .flatMap((v) => v.folders)
      .map((f) => f.progress)
      .filter((p): p is SyncProgress => p !== undefined && !isTerminalPhase(p.phase) && p.phase !== 'idle');
    if (active.length > 0) {
      out.push('');
      out.push(c.dim('in progress'));
      for (const p of active) out.push(`  ${formatProgressLine(p, c)}`);
    }
  }

  if (!status.loggedIn) {
    out.push('');
    out.push(c.dim('not logged in — run: lowscramble login <email>'));
  }
  return out.join('\n');
}

// ── vaults / folders ─────────────────────────────────────────────────────────

export function formatVaultList(vaults: readonly Vault[], c: Colors, now: number): string {
  if (vaults.length === 0) {
    return c.dim('no vaults configured — create one with: lowscramble vault add <name>');
  }
  const rows = vaults.map((v) => [
    cell(v.name, c.bold),
    cell(v.defaultMode, v.defaultMode === 'sync' ? c.cyan : c.blue),
    cell(v.scrambleRemotePath),
    cell(String(v.folders.length)),
    cell(formatRelative(v.createdAt, now), c.dim),
    cell(v.id, c.dim),
  ]);
  return renderTable(['name', 'mode', 'remote path', 'folders', 'created', 'id'], rows, c, [
    'l',
    'l',
    'l',
    'r',
    'l',
    'l',
  ]);
}

export function formatFolderList(
  vaultName: string,
  folders: readonly FolderPairStatus[],
  c: Colors,
  now: number,
): string {
  if (folders.length === 0) {
    return c.dim(`no folder pairs in "${vaultName}" — add one with: lowscramble folder add <vaultId> <localPath>`);
  }
  const rows = folders.map((f) => {
    const flags = [
      f.enabled ? '' : 'disabled',
      f.needsResync ? 'needs-resync' : '',
      f.progress && !isTerminalPhase(f.progress.phase) && f.progress.phase !== 'idle'
        ? f.progress.phase
        : '',
    ].filter((s) => s !== '');
    return [
      cell(f.localPath),
      cell(f.remoteSubpath),
      cell(f.mode, f.mode === 'sync' ? c.cyan : c.blue),
      cell(String(f.conflictCount), f.conflictCount > 0 ? c.magenta : c.dim),
      cell(f.lastSync ? formatRelative(f.lastSync.at, now) : NONE, f.lastSync?.ok === false ? c.red : c.plain),
      cell(flags.join(', '), f.needsResync ? c.yellow : c.dim),
      cell(f.pairId, c.dim),
    ];
  });
  const table = renderTable(
    ['local path', 'remote', 'mode', 'conflicts', 'last sync', 'flags', 'pair id'],
    rows,
    c,
    ['l', 'l', 'l', 'r', 'l', 'l', 'l'],
  );
  const needsResync = folders.some((f) => f.needsResync);
  return needsResync
    ? `${table}\n${c.dim('needs-resync: run `lowscramble sync resync <vaultId> <pairId>` to build the bisync baseline')}`
    : table;
}

// ── conflicts ────────────────────────────────────────────────────────────────

export function formatConflictList(conflicts: readonly SyncConflict[], c: Colors, now: number): string {
  if (conflicts.length === 0) return c.green('no unresolved conflicts');
  const rows = conflicts.map((x) => [
    cell(x.path),
    cell(formatBytes(x.localSize), c.dim),
    cell(formatRelative(x.localModified, now), c.dim),
    cell(formatBytes(x.remoteSize), c.dim),
    cell(formatRelative(x.remoteUploadedAt, now), c.dim),
    cell(formatRelative(x.detectedAt, now), c.dim),
    cell(`${x.vaultId}/${x.pairId}`, c.dim),
  ]);
  const table = renderTable(
    ['path', 'local', 'modified', 'remote', 'uploaded', 'detected', 'vault/pair'],
    rows,
    c,
    ['l', 'r', 'l', 'r', 'l', 'l', 'l'],
  );
  return [
    table,
    '',
    c.dim('both versions are preserved — nothing has been overwritten (ADR-0005).'),
    c.dim('"uploaded" is the cloud upload time, NOT the authoring time — the bridge exposes no remote modtime.'),
    c.dim('resolve with: lowscramble conflicts resolve <vaultId> <pairId> <path> --keep local|remote'),
  ].join('\n');
}

// ── activity / events ────────────────────────────────────────────────────────

export function formatActivityLine(e: ActivityEntry, c: Colors, tz?: string): string {
  const scope = sanitizeText(
    [e.vaultId, e.pairId].filter((s): s is string => s !== undefined && s !== '').join('/'),
  );
  const level = levelStyle(e.level, c)(e.level.padEnd(5));
  // The message can carry a filename verbatim (e.g. "Conflict on <path>"), so sanitise it — a
  // crafted filename could otherwise inject ANSI escapes into the operator's terminal.
  return `${c.dim(formatClock(e.at, tz))}  ${level}  ${scope !== '' ? `${c.dim(`${scope} `)}` : ''}${sanitizeText(e.message)}`;
}

export function formatActivityList(entries: readonly ActivityEntry[], c: Colors, tz?: string): string {
  if (entries.length === 0) return c.dim('no activity recorded yet');
  return entries.map((e) => formatActivityLine(e, c, tz)).join('\n');
}

/** One-line live progress, used by `sync now -f` and by `status`. */
export function formatProgressLine(p: SyncProgress, c: Colors): string {
  const parts: string[] = [phaseStyle(p.phase, c)(p.phase)];
  if (p.totalBytes !== undefined && p.totalBytes > 0) {
    const pct = Math.min(100, Math.round((p.transferredBytes / p.totalBytes) * 100));
    parts.push(`${String(pct).padStart(3)}%`);
    parts.push(`${formatBytes(p.transferredBytes)}/${formatBytes(p.totalBytes)}`);
  } else if (p.transferredBytes > 0) {
    parts.push(formatBytes(p.transferredBytes));
  }
  const files = p.totalFiles !== undefined ? `${p.files}/${p.totalFiles} files` : `${p.files} files`;
  parts.push(files);
  if (p.speedBps !== undefined) parts.push(formatRate(p.speedBps));
  if (p.etaSeconds !== undefined) parts.push(`eta ${formatDuration(p.etaSeconds)}`);
  if (p.errors > 0) parts.push(c.red(`${p.errors} errors`));
  if (p.currentFile !== undefined && p.currentFile !== '') parts.push(c.dim(truncate(p.currentFile, 48)));
  return parts.join('  ');
}

/** Renders a streamed `ControlEvent` for `-f`. Returns `undefined` for events with no line. */
export function formatEventLine(ev: ControlEvent, c: Colors, now: number, tz?: string): string | undefined {
  switch (ev.type) {
    case 'activity':
      return formatActivityLine(ev.entry, c, tz);
    case 'sync.progress':
      return `${c.dim(ev.progress.vaultId.slice(0, 8))}  ${formatProgressLine(ev.progress, c)}`;
    case 'bridge.status':
      return `${c.dim('bridge')}  ${ev.bridge.healthy ? c.green('healthy') : c.yellow('unhealthy')}${
        ev.bridge.lastError !== undefined ? `  ${ev.bridge.lastError}` : ''
      }`;
    case 'vault.state':
      return `${c.dim('vault ')}  ${ev.vaultId}  ${vaultStateStyle(ev.state, c)(ev.state)}`;
    case 'conflict.new':
      // `conflict.path` is a filename from the vault — sanitise before it reaches the terminal.
      return `${c.magenta('conflict')}  ${sanitizeText(ev.conflict.path)}  ${c.dim(
        `${ev.conflict.vaultId}/${ev.conflict.pairId} · ${formatRelative(ev.conflict.detectedAt, now)}`,
      )}`;
    case 'status':
      // The periodic full-status push is noise in a line-oriented feed.
      return undefined;
  }
}

// ── settings ─────────────────────────────────────────────────────────────────

function flatten(prefix: string, value: unknown, out: [string, string][]): void {
  if (value === null || typeof value !== 'object') {
    out.push([prefix, value === null ? 'null' : String(value)]);
    return;
  }
  if (Array.isArray(value)) {
    out.push([prefix, value.length === 0 ? '[]' : value.map((v) => String(v)).join(', ')]);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    flatten(prefix === '' ? k : `${prefix}.${k}`, v, out);
  }
}

export function formatSettings(data: { device: unknown; global: unknown }, c: Colors): string {
  const sections: string[] = [];
  for (const [title, value] of [
    ['device (never synced)', data.device],
    ['global (synced, no secrets, no local paths)', data.global],
  ] as const) {
    const fields: [string, string][] = [];
    flatten('', value, fields);
    sections.push(
      `${c.bold(title)}\n${fields.length === 0 ? c.dim('  (empty)') : renderFields(fields, c)}`,
    );
  }
  return sections.join('\n\n');
}
