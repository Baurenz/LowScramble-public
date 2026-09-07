import test from 'node:test';
import assert from 'node:assert/strict';
import type { ActivityEntry, DaemonStatus, FolderPairStatus, SyncConflict, SyncProgress } from '@lowscramble/ipc';
import { cell, makeColors, renderTable, sanitizeText, shouldColor } from './colors.js';
import {
  formatActivityLine,
  formatBytes,
  formatConflictList,
  formatDuration,
  formatEventLine,
  formatFolderList,
  formatProgressLine,
  formatRelative,
  formatStatus,
  formatVaultList,
  isTerminalPhase,
  truncate,
} from './format.js';
import type { Vault } from './types.js';

const PLAIN = makeColors(false);
const COLOR = makeColors(true);
const NOW = Date.parse('2026-07-22T12:00:00.000Z');

// ── colour policy ────────────────────────────────────────────────────────────

test('colour is on only for a TTY without $NO_COLOR, and an explicit flag always wins', () => {
  assert.equal(shouldColor({ isTTY: true, env: {} }), true);
  assert.equal(shouldColor({ isTTY: false, env: {} }), false, 'piped output must stay escape-free');
  assert.equal(shouldColor({ isTTY: true, env: { NO_COLOR: '1' } }), false);
  // no-color.org: an EMPTY NO_COLOR does not disable colour.
  assert.equal(shouldColor({ isTTY: true, env: { NO_COLOR: '' } }), true);
  assert.equal(shouldColor({ isTTY: false, env: {}, override: true }), true);
  assert.equal(shouldColor({ isTTY: true, env: {}, override: false }), false);
});

test('makeColors(false) is the identity, so every formatter is testable as plain text', () => {
  assert.equal(PLAIN.red('x'), 'x');
  assert.equal(PLAIN.bold('x'), 'x');
  assert.ok(COLOR.red('x').includes('['));
  assert.equal(COLOR.red(''), '', 'never emit escapes around an empty cell');
});

// ── table ────────────────────────────────────────────────────────────────────

test('renderTable aligns on plain text and drops trailing padding', () => {
  const out = renderTable(
    ['name', 'size'],
    [
      [cell('a'), cell('1')],
      [cell('longer'), cell('22')],
    ],
    PLAIN,
    ['l', 'r'],
  );
  assert.deepEqual(out.split('\n'), ['NAME    SIZE', 'a          1', 'longer    22']);
});

test('renderTable widths ignore colour escapes, so styled rows stay aligned', () => {
  const out = renderTable(
    ['a', 'b'],
    [
      [cell('x', COLOR.red), cell('end')],
      [cell('xxxxx'), cell('end')],
    ],
    COLOR,
  );
  const lines = out.split('\n');
  // Strip escapes and compare the column start of "end" on both rows.
  const strip = (s: string): string => s.replace(/\[[0-9;]*m/g, '');
  assert.equal((strip(lines[1] ?? '')).indexOf('end'), (strip(lines[2] ?? '')).indexOf('end'));
});

test('renderTable returns an empty string for an empty body', () => {
  assert.equal(renderTable(['a'], [], PLAIN), '');
});

// ── scalar formatters ────────────────────────────────────────────────────────

test('formatBytes uses binary units and degrades gracefully', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(999), '999 B');
  assert.equal(formatBytes(1024), '1.0 KiB');
  assert.equal(formatBytes(1536), '1.5 KiB');
  assert.equal(formatBytes(20 * 1024 ** 4), '20 TiB');
  assert.equal(formatBytes(undefined), '-');
  assert.equal(formatBytes(Number.NaN), '-');
});

test('formatDuration is compact and monotonic', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(59), '59s');
  assert.equal(formatDuration(61), '1m01s');
  assert.equal(formatDuration(3661), '1h01m');
  assert.equal(formatDuration(90000), '1d01h');
  assert.equal(formatDuration(undefined), '-');
});

test('formatRelative is deterministic against an injected clock', () => {
  assert.equal(formatRelative('2026-07-22T11:58:00.000Z', NOW), '2m00s ago');
  assert.equal(formatRelative('2026-07-22T11:59:59.000Z', NOW), 'just now');
  assert.equal(formatRelative(undefined, NOW), '-');
  assert.equal(formatRelative('not-a-date', NOW), 'not-a-date');
});

test('truncate keeps the head and marks the cut', () => {
  assert.equal(truncate('short', 10), 'short');
  assert.equal(truncate('abcdefghij', 5), 'abcd…');
});

test('isTerminalPhase treats conflict as terminal — it needs a human, not more polling', () => {
  assert.equal(isTerminalPhase('conflict'), true);
  assert.equal(isTerminalPhase('done'), true);
  assert.equal(isTerminalPhase('error'), true);
  assert.equal(isTerminalPhase('cancelled'), true);
  assert.equal(isTerminalPhase('transferring'), false);
  assert.equal(isTerminalPhase('queued'), false);
});

// ── fixtures ─────────────────────────────────────────────────────────────────

const progress: SyncProgress = {
  vaultId: 'v1',
  pairId: 'pair-0001',
  jobId: 'job-1',
  phase: 'transferring',
  transferredBytes: 512 * 1024,
  totalBytes: 1024 * 1024,
  files: 3,
  totalFiles: 10,
  errors: 0,
  speedBps: 2 * 1024 * 1024,
  etaSeconds: 12,
  currentFile: 'holiday/IMG_0001.jpg',
};

const folder: FolderPairStatus = {
  pairId: 'pair-0001',
  localPath: '/srv/photos',
  remoteSubpath: 'photos',
  mode: 'sync',
  enabled: true,
  conflictCount: 0,
  needsResync: false,
};

const status: DaemonStatus = {
  version: '0.1.0',
  health: 'ready',
  host: 'homeserver',
  platform: 'linux',
  loggedIn: true,
  account: { email: 'me@example.com', plan: 'premium', usedBytes: 1024 ** 3, quotaBytes: 20 * 1024 ** 4 },
  bridge: { running: true, url: 'http://127.0.0.1:1900', healthy: true, restarts: 0 },
  rclone: { running: true, version: 'v1.74.4', rcUrl: 'http://127.0.0.1:5572' },
  vaults: [
    {
      id: 'vault-1',
      name: 'photos',
      state: 'unlocked',
    encryption: 'passphrase',
      scrambleRemotePath: '/vaults/photos',
      folders: [folder],
      totalConflicts: 0,
      lastSync: { at: '2026-07-22T11:30:00.000Z', ok: true, summary: '12 files' },
    },
  ],
  issues: [],
};

// ── composite formatters ─────────────────────────────────────────────────────

test('formatProgressLine shows percentage, sizes, files, rate and eta', () => {
  const line = formatProgressLine(progress, PLAIN);
  assert.match(line, /transferring/);
  assert.match(line, / 50%/);
  assert.match(line, /512 KiB\/1\.0 MiB/);
  assert.match(line, /3\/10 files/);
  assert.match(line, /2\.0 MiB\/s/);
  assert.match(line, /eta 12s/);
  assert.match(line, /IMG_0001\.jpg/);
});

test('formatProgressLine omits the percentage when the total is unknown', () => {
  const { totalBytes: _tb, totalFiles: _tf, ...unknownTotals } = progress;
  const line = formatProgressLine(unknownTotals, PLAIN);
  assert.doesNotMatch(line, /%/);
  assert.match(line, /3 files/);
});

test('formatStatus surfaces health, account, bridge and the vault table', () => {
  const out = formatStatus(status, PLAIN, NOW);
  assert.match(out, /daemon\s+ready/);
  assert.match(out, /me@example\.com/);
  assert.match(out, /1\.0 GiB of 20 TiB used/);
  assert.match(out, /bridge\s+healthy/);
  assert.match(out, /rclone\s+running/);
  assert.match(out, /photos\s+unlocked/);
  assert.match(out, /30m00s ago/);
  assert.doesNotMatch(out, /not logged in/);
});

test('formatStatus names the build behind the version, and omits it when unstamped', () => {
  // Every workspace ships one version now, so `v0.3.0` alone no longer identifies a build —
  // but a daemon that sends no stamp (an older one over the tailnet) must not render "unknown"
  // in a column of its own; the field simply is not there.
  assert.doesNotMatch(formatStatus(status, PLAIN, NOW), /build /);
  const stamped = formatStatus(
    { ...status, build: { commit: '4454c3f75a1f2beedfaaf9576f865610eaae045f', builtAt: '2026-08-21T00:57:44.125Z' } },
    PLAIN,
    NOW,
  );
  assert.match(stamped, /v0\.1\.0 · build 4454c3f · homeserver · linux/);
  assert.doesNotMatch(stamped, /uncommitted/);
  const dirty = formatStatus(
    {
      ...status,
      build: { commit: '4454c3f75a1f2beedfaaf9576f865610eaae045f', builtAt: '2026-08-21T00:57:44.125Z', dirty: true },
    },
    PLAIN,
    NOW,
  );
  // A word, never a `-dirty` suffix on the sha: a suffixed sha gets pasted into `git show`.
  assert.match(dirty, /build 4454c3f \(uncommitted\)/);
});

test('formatStatus calls out a logged-out daemon and lists issues', () => {
  const out = formatStatus(
    {
      ...status,
      health: 'degraded',
      loggedIn: false,
      issues: ['bridge restarted 3 times'],
      bridge: { running: false, url: '', healthy: false, restarts: 3, lastError: 'exit 1' },
    },
    PLAIN,
    NOW,
  );
  assert.match(out, /issues/);
  assert.match(out, /bridge restarted 3 times/);
  assert.match(out, /logged out/);
  assert.match(out, /lowscramble login <email>/);
});

test('formatStatus does not call a signed-in-but-account-loading daemon "logged out"', () => {
  // Right after a (re)start the daemon reports loggedIn:true before the account/quota snapshot has
  // loaded, so `account` is briefly absent. That must NOT render as "logged out" (regression).
  const { account: _omit, ...noAccount } = status;
  const out = formatStatus({ ...noAccount, loggedIn: true }, PLAIN, NOW);
  assert.doesNotMatch(out, /logged out/);
  assert.match(out, /signed in/);
});

test('formatStatus tells a fresh install what to do next', () => {
  const out = formatStatus({ ...status, vaults: [] }, PLAIN, NOW);
  assert.match(out, /no vaults configured/);
  assert.match(out, /lowscramble vault add <name>/);
});

test('formatVaultList prints the id — the handle every other command needs', () => {
  const vault: Vault = {
    id: 'vault-1',
    name: 'photos',
    scrambleRemotePath: '/vaults/photos',
    cryptKeyRef: 'vault:vault-1:crypt',
    defaultMode: 'sync',
    encryption: 'passphrase',
    crypt: { filenameEncryption: 'standard', directoryNameEncryption: true },
    folders: [],
    schedule: {},
    createdAt: '2026-07-20T12:00:00.000Z',
    updatedAt: '2026-07-22T11:00:00.000Z',
  };
  const out = formatVaultList([vault], PLAIN, NOW);
  assert.match(out, /photos/);
  assert.match(out, /vault-1/);
  assert.match(out, /\/vaults\/photos/);
  assert.match(formatVaultList([], PLAIN, NOW), /no vaults configured/);
});

test('formatFolderList flags a pair with no bisync baseline and says how to fix it', () => {
  const out = formatFolderList('photos', [{ ...folder, needsResync: true, enabled: false }], PLAIN, NOW);
  assert.match(out, /needs-resync/);
  assert.match(out, /disabled/);
  assert.match(out, /sync resync <vaultId> <pairId>/);
  assert.match(formatFolderList('photos', [], PLAIN, NOW), /no folder pairs in "photos"/);
});

test('formatConflictList never implies a winner and labels the remote timestamp honestly', () => {
  const conflict: SyncConflict = {
    vaultId: 'v1',
    pairId: 'pair-0001',
    path: 'notes/todo.md',
    detectedAt: '2026-07-22T11:55:00.000Z',
    localSize: 120,
    remoteSize: 340,
    localModified: '2026-07-22T11:50:00.000Z',
    remoteUploadedAt: '2026-07-22T11:40:00.000Z',
  };
  const out = formatConflictList([conflict], PLAIN, NOW);
  assert.match(out, /notes\/todo\.md/);
  assert.match(out, /both versions are preserved/);
  assert.match(out, /upload time, NOT the authoring time/);
  assert.match(out, /--keep local\|remote/);
  assert.match(formatConflictList([], PLAIN, NOW), /no unresolved conflicts/);
});

test('activity lines carry level and scope', () => {
  const entry: ActivityEntry = {
    id: 'a1',
    at: '2026-07-22T11:59:00.000Z',
    level: 'error',
    vaultId: 'v1',
    pairId: 'p1',
    message: 'rclone exited 1',
  };
  const line = formatActivityLine(entry, PLAIN, 'UTC');
  assert.match(line, /11:59:00/);
  assert.match(line, /error/);
  assert.match(line, /v1\/p1/);
  assert.match(line, /rclone exited 1/);
});

test('daemon-supplied text is stripped of control characters before it reaches the terminal', () => {
  // Regression (CWE-150): a conflict path or vault name from a shared vault could carry `ESC[2J`
  // (clear screen) and paint a fake "all clear" over real output, or drive OSC title/clipboard
  // sequences. The data is sanitised before the CLI wraps it in its own SGR colours.
  const ESC = '\u001b';
  assert.equal(sanitizeText(`photos${ESC}[2Jx\u0007`), 'photos[2Jx'); // ESC + BEL gone, text kept
  assert.ok(!cell(`name${ESC}[31mred`).text.includes(ESC));

  const conflict: SyncConflict = {
    vaultId: 'v1',
    pairId: 'p1',
    path: `notes/${ESC}[2Jfake.md`,
    detectedAt: '2026-07-22T11:55:00.000Z',
    localSize: 1,
    remoteSize: 1,
    localModified: '2026-07-22T11:50:00.000Z',
    remoteUploadedAt: '2026-07-22T11:40:00.000Z',
  };
  assert.ok(!formatConflictList([conflict], PLAIN, NOW).includes(ESC));

  const entry: ActivityEntry = {
    id: 'a1',
    at: '2026-07-22T11:59:00.000Z',
    level: 'warn',
    message: `Conflict on x${ESC}[2Jy`,
  };
  assert.ok(!formatActivityLine(entry, PLAIN, 'UTC').includes(ESC));
});

test('formatEventLine renders each event kind and drops the periodic status push', () => {
  assert.match(formatEventLine({ type: 'sync.progress', progress }, PLAIN, NOW) ?? '', /transferring/);
  assert.match(
    formatEventLine({ type: 'vault.state', vaultId: 'v1', state: 'locked' }, PLAIN, NOW) ?? '',
    /locked/,
  );
  assert.match(
    formatEventLine(
      { type: 'bridge.status', bridge: { running: true, url: 'u', healthy: false, restarts: 1, lastError: 'boom' } },
      PLAIN,
      NOW,
    ) ?? '',
    /unhealthy.*boom/,
  );
  // A full DaemonStatus dump would swamp a line-oriented feed.
  assert.equal(formatEventLine({ type: 'status', status }, PLAIN, NOW), undefined);
});
